import json
import os
import socket
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
import tempfile
from threading import Event, Thread
from time import monotonic_ns
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from tools.model_concurrency_gateway import (
    Gateway,
    GatewayHTTPServer,
    _count_jev_tokens,
    _decode_greedy,
    _handle_jev_worker_message,
    _load_jev_agent,
    _load_jev_agents,
    _prefill_in_chunks,
    _resolve_jev_encoder_id,
    _resolve_model_root,
    _yield_for_jev,
)


class StubWorkers:
    def _handle_planner_http(self, handler, payload, received_ns):
        self.planner_payload = payload
        return {
            "status": "completed",
            "request_id": "planner-test",
            "model": "Qwen3.5-4B",
            "output": {
                "content": "{}",
                "finish_reason": "stop",
                "prompt_tokens": 8,
                "completion_tokens": 2,
                "total_tokens": 10,
            },
        }

    def _handle_jev_http(self, handler, payload, received_ns):
        self.jev_lane = handler.headers["X-Jev-Lane"]
        self.jev_role = handler.headers["X-Jev-Role"]
        return {"answers": {"action": {"choice": "a0"}}}


class ModelGatewayProtocolTest(TestCase):
    def setUp(self):
        self.workers = StubWorkers()
        self.server = GatewayHTTPServer(("127.0.0.1", 0), self.workers)
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def post(self, path, payload, headers=None):
        url = f"http://127.0.0.1:{self.server.server_port}{path}"
        request = Request(url, data=json.dumps(payload).encode(), headers=headers or {}, method="POST")
        with urlopen(request, timeout=3) as response:
            return json.load(response)

    def test_openai_planner_contract_limits_output_and_uses_opt_in_yield(self):
        with patch.dict(os.environ, {"MC_4B_YIELD_FOR_JEV": "1"}):
            response = self.post("/api/v1/chat/completions", {
                "messages": [{"role": "user", "content": "Choose a method."}], "max_tokens": 256,
            })
        self.assertEqual(response["choices"][0]["message"]["content"], "{}")
        self.assertEqual(response["usage"]["total_tokens"], 10)
        self.assertEqual(self.workers.planner_payload["output_tokens"], 128)
        self.assertEqual(self.workers.planner_payload["yield_stride"], 1)
        self.assertFalse(self.workers.planner_payload["force_length"])

    def test_system_one_receives_an_independent_survival_lane_and_nav_role(self):
        response = self.post("/api/alpha/decisions", {"state": "test", "questions": {}},
                             {"X-Jev-Lane": "survival", "X-Jev-Role": "nav"})
        self.assertEqual(response["answers"]["action"]["choice"], "a0")
        self.assertEqual(self.workers.jev_lane, "survival")
        self.assertEqual(self.workers.jev_role, "nav")

    def test_closed_http_connection_cancels_the_active_planner_and_releases_its_slot(self):
        with patch.object(Gateway, "_start_workers"), patch.object(Gateway, "_start_server"):
            gateway = Gateway(".")
        started = Event()
        requests = []

        class PlannerConnection:
            def send(self, request):
                requests.append(request["request_id"])
                started.set()

            def recv(self):
                cancelled = len(requests) == 1 and gateway._planner_cancel.wait(2)
                result = StubWorkers()._handle_planner_http(None, None, None)
                if cancelled:
                    result["status"] = "cancelled"
                    result["timestamps"] = {"cancellation_observed_ns": monotonic_ns()}
                return result

        gateway._planner_connection = PlannerConnection()
        self.server.gateway = gateway
        payload = json.dumps({"messages": [{"role": "user", "content": "Choose a method."}]}).encode()
        with socket.create_connection(self.server.server_address, timeout=2) as client:
            client.sendall(b"POST /api/v1/chat/completions HTTP/1.1\r\nHost: localhost\r\n"
                           b"Content-Type: application/json\r\nX-Request-ID: cancelled\r\n"
                           + f"Content-Length: {len(payload)}\r\n\r\n".encode() + payload)
            self.assertTrue(started.wait(1))
        result = self.post("/api/v1/chat/completions", json.loads(payload), {"X-Request-ID": "next"})
        self.assertEqual(result["choices"][0]["message"]["content"], "{}")
        self.assertEqual(requests, ["cancelled", "next"])
        self.assertIsNotNone(gateway._last_cancelled_planner)
        self.assertFalse(gateway._planner_busy)

    def test_dead_jev_worker_returns_503_without_entering_its_queue(self):
        with patch.object(Gateway, "_start_workers"), patch.object(Gateway, "_start_server"):
            gateway = Gateway(".")

        class DeadWorker:
            def is_alive(self):
                return False

        class PlannerConnection:
            def send(self, request):
                pass

            def recv(self):
                return StubWorkers()._handle_planner_http(None, None, None)

        gateway._jev_process = DeadWorker()
        gateway._jev_ready = True
        gateway._planner_connection = PlannerConnection()
        gateway.phase.value = "decode"
        self.server.gateway = gateway
        with self.assertRaises(HTTPError) as raised:
            self.post("/api/alpha/decisions", {"state": "test", "questions": {}},
                      {"X-Jev-Lane": "survival", "X-Jev-Role": "nav"})
        with raised.exception as response:
            self.assertEqual(response.code, 503)
            payload = json.load(response)
            self.assertEqual(payload["planner_phase"], "decode")
            self.assertEqual(payload["lane"], "survival")
            self.assertEqual(payload["role"], "nav")
        self.assertTrue(gateway._jev_queue.empty())
        plan = self.post("/api/v1/chat/completions", {"messages": [{"role": "user", "content": "Plan."}]})
        self.assertEqual(plan["choices"][0]["message"]["content"], "{}")

    def test_jev_worker_disconnect_returns_503_for_dispatched_and_queued_requests(self):
        with patch.object(Gateway, "_start_workers"), patch.object(Gateway, "_start_server"):
            gateway = Gateway(".")
        dispatched = Event()
        connection_closed = Event()

        class ActiveWorker:
            def is_alive(self):
                return True

        class ClosedConnection:
            def send(self, request):
                dispatched.set()

            def recv(self):
                if not connection_closed.wait(2):
                    raise TimeoutError("second request did not enter the queue")
                raise EOFError

        def post_jev(request_id):
            try:
                self.post("/api/alpha/decisions", {"state": "test", "questions": {}},
                          {"X-Request-ID": request_id})
            except HTTPError as response:
                with response:
                    return response.code, json.load(response)
            self.fail("Jev request unexpectedly succeeded")

        original_put = gateway._jev_queue.put

        def put_and_disconnect(entry):
            original_put(entry)
            if entry[2].request_id == "queued":
                connection_closed.set()

        gateway._jev_process = ActiveWorker()
        gateway._jev_connection = ClosedConnection()
        gateway._jev_ready = True
        self.server.gateway = gateway
        dispatcher = Thread(target=gateway._jev_dispatcher, daemon=True)
        dispatcher.start()
        self.addCleanup(dispatcher.join, 2)
        self.addCleanup(gateway._stop.set)
        with patch.object(gateway._jev_queue, "put", side_effect=put_and_disconnect):
            with ThreadPoolExecutor(max_workers=1) as executor:
                active = executor.submit(post_jev, "active")
                self.assertTrue(dispatched.wait(1))
                queued_result = post_jev("queued")
                active_result = active.result(timeout=3)
        for code, payload in (active_result, queued_result):
            self.assertEqual(code, 503)
            self.assertEqual(payload["status"], "jev_unavailable")
            self.assertFalse(payload["planner_concurrent"])
        self.assertTrue(gateway._jev_queue.empty())
        self.assertFalse(gateway._jev_ready)
        self.assertFalse(gateway._jev_busy)

    def get(self, path):
        url = f"http://127.0.0.1:{self.server.server_port}{path}"
        with urlopen(Request(url, method="GET"), timeout=3) as response:
            return json.load(response)

    def test_planner_disabled_mode_reports_healthy_and_rejects_planner_routes(self):
        class ActiveWorker:
            pid = 4321

            def is_alive(self):
                return True

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            jev_dir = root / "mc-models" / "TinyJev-AnkitAI-0.6B"
            jev_dir.mkdir(parents=True)
            resolved = _resolve_model_root(root, enable_planner=False)
            self.assertEqual(resolved, (root / "mc-models").resolve())

        with patch.object(Gateway, "_start_workers"), patch.object(Gateway, "_start_server"):
            gateway = Gateway(".", enable_planner=False)
        gateway._jev_process = ActiveWorker()
        gateway._jev_ready = True
        gateway._jev_model_ids = {"jev_task": "decider-4b", "jev_nav": "decider-4b"}
        gateway._jev_encoders = {"jev_task": "TinyJevFamily:decider-4b", "jev_nav": "TinyJevFamily:decider-4b"}
        self.server.gateway = gateway

        health = self.get("/health")
        self.assertTrue(health["ok"])
        self.assertFalse(health["planner"]["enabled"])
        self.assertIsNone(health["planner"]["model"])
        self.assertFalse(health["planner"]["alive"])
        self.assertEqual(health["jev"]["models"], {"jev_task": "decider-4b", "jev_nav": "decider-4b"})
        self.assertEqual(
            health["jev"]["encoders"],
            {"jev_task": "TinyJevFamily:decider-4b", "jev_nav": "TinyJevFamily:decider-4b"},
        )

        with self.assertRaises(HTTPError) as raised:
            self.post("/api/v1/chat/completions", {"messages": [{"role": "user", "content": "Plan."}]})
        with raised.exception as response:
            self.assertEqual(response.code, 503)
            payload = json.load(response)
            self.assertEqual(payload["status"], "planner_disabled")

        with self.assertRaises(HTTPError) as cancel_raised:
            self.post("/cancel", {})
        with cancel_raised.exception as response:
            self.assertEqual(response.code, 404)
            payload = json.load(response)
            self.assertEqual(payload["status"], "not_found")

    def test_jev_directory_and_model_identity_resolution(self):
        with tempfile.TemporaryDirectory() as tmp:
            task_dir = Path(tmp) / "decider-4b"
            nav_dir = Path(tmp) / "tinyjev-nav"
            task_dir.mkdir()
            nav_dir.mkdir()

            with patch.dict(os.environ, {"MC_JEV_TASK_MODEL_DIR": str(task_dir)}, clear=False):
                os.environ.pop("MC_JEV_NAV_MODEL_DIR", None)
                os.environ.pop("MC_JEV_MODEL_DIR", None)
                os.environ.pop("MC_JEV_MODEL_ID", None)
                with patch.object(Gateway, "_start_workers"), patch.object(Gateway, "_start_server"):
                    gateway = Gateway(tmp, enable_planner=False)
                dirs, ids = gateway._resolve_jev_configuration()
                self.assertEqual(dirs["jev_task"], str(task_dir.resolve()))
                self.assertEqual(dirs["jev_nav"], str(task_dir.resolve()))
                self.assertEqual(ids, {"jev_task": "decider-4b", "jev_nav": "decider-4b"})

            with patch.dict(
                os.environ,
                {
                    "MC_JEV_TASK_MODEL_DIR": str(task_dir),
                    "MC_JEV_NAV_MODEL_DIR": str(nav_dir),
                },
                clear=False,
            ):
                os.environ.pop("MC_JEV_MODEL_DIR", None)
                os.environ.pop("MC_JEV_MODEL_ID", None)
                with patch.object(Gateway, "_start_workers"), patch.object(Gateway, "_start_server"):
                    gateway = Gateway(tmp, enable_planner=False)
                dirs, ids = gateway._resolve_jev_configuration()
                self.assertEqual(dirs["jev_task"], str(task_dir.resolve()))
                self.assertEqual(dirs["jev_nav"], str(nav_dir.resolve()))
                self.assertEqual(ids, {"jev_task": "decider-4b", "jev_nav": "tinyjev-nav"})

    def test_token_count_route_counts_single_and_batch_without_setting_jev_waiting(self):
        class ActiveWorker:
            def is_alive(self):
                return True

        class CountConnection:
            def __init__(self):
                self.ops = []

            def send(self, request):
                self.ops.append(request["op"])
                self.last = request

            def recv(self):
                payload = self.last["payload"]
                if "requests" in payload:
                    return {
                        "type": "result",
                        "request_id": self.last["request_id"],
                        "ok": True,
                        "status": "completed",
                        "http_status": 200,
                        "model": "decider-4b",
                        "encoder": "FakeFamily:decider-4b",
                        "results": [
                            {
                                "input_tokens": len(item["state"]) + 5,
                                "state_prefix_tokens": len(item["state"]),
                                "question_branch_tokens": 5,
                                "token_count_cache_hit": False,
                            }
                            for item in payload["requests"]
                        ],
                    }
                return {
                    "type": "result",
                    "request_id": self.last["request_id"],
                    "ok": True,
                    "status": "completed",
                    "http_status": 200,
                    "model": "decider-4b",
                    "encoder": "FakeFamily:decider-4b",
                    "input_tokens": 12,
                    "state_prefix_tokens": 7,
                    "question_branch_tokens": 5,
                    "token_count_cache_hit": False,
                }

        with patch.object(Gateway, "_start_workers"), patch.object(Gateway, "_start_server"):
            gateway = Gateway(".", enable_planner=False)
        gateway._jev_process = ActiveWorker()
        gateway._jev_connection = CountConnection()
        gateway._jev_model_ids = {"jev_task": "decider-4b", "jev_nav": "decider-4b"}
        gateway._jev_encoders = {"jev_task": "FakeFamily:decider-4b", "jev_nav": "FakeFamily:decider-4b"}
        self.server.gateway = gateway

        with self.assertRaises(HTTPError) as unavailable:
            self.post("/api/alpha/tokens", {"state": "hello", "questions": {"action": {}}})
        with unavailable.exception as response:
            self.assertEqual(response.code, 503)
            self.assertEqual(json.load(response)["status"], "jev_unavailable")

        gateway._jev_ready = True
        dispatcher = Thread(target=gateway._jev_dispatcher, daemon=True)
        dispatcher.start()
        self.addCleanup(dispatcher.join, 2)
        self.addCleanup(gateway._stop.set)

        waiting_observed = []
        original_send = gateway._jev_connection.send

        def wrapped_send(req):
            waiting_observed.append((gateway._jev_waiting.is_set(), gateway._jev_idle.is_set()))
            original_send(req)

        gateway._jev_connection.send = wrapped_send

        single = self.post("/api/alpha/tokens", {"state": "abcdefg", "questions": {"action": {}}})
        self.assertEqual(single["input_tokens"], 12)
        self.assertEqual(single["model"], "decider-4b")
        self.assertEqual(single["encoder"], "FakeFamily:decider-4b")

        batch = self.post(
            "/api/alpha/tokens",
            {
                "requests": [
                    {"state": "ab", "questions": {"action": {}}},
                    {"state": "abcd", "questions": {"action": {}}},
                ]
            },
        )
        self.assertEqual(batch["model"], "decider-4b")
        self.assertEqual([row["input_tokens"] for row in batch["results"]], [7, 9])
        self.assertEqual(waiting_observed, [(False, True), (False, True)])
        self.assertFalse(gateway._jev_waiting.is_set())
        self.assertTrue(gateway._jev_idle.is_set())

        with self.assertRaises(HTTPError) as bad_req:
            self.post("/api/alpha/tokens", {"requests": []})
        with bad_req.exception as response:
            self.assertEqual(response.code, 400)

    def test_jev_worker_token_count_helper_and_max_input_tokens_guard(self):
        class FakeFamily:
            def __init__(self):
                self.encode_calls = 0

            def encode(self, item):
                self.encode_calls += 1
                prefix = [1] * len(item["state"].split())
                branch = [2] * max(1, len(item["questions"]))
                return SimpleNamespace(prefix=prefix, rows=[branch])

        class FakeAgent:
            def __init__(self):
                self.family = FakeFamily()
                self.systemone_calls = 0

            def systemone(self, payload):
                self.systemone_calls += 1
                return {
                    "answers": {
                        "action": {
                            "choice": "a0",
                            "probabilities": {"a0": 0.9, "a1": 0.1},
                        }
                    }
                }

        fake_torch = SimpleNamespace(
            cuda=SimpleNamespace(
                synchronize=lambda: None,
                reset_peak_memory_stats=lambda: None,
                max_memory_allocated=lambda: 1024**3,
                max_memory_reserved=lambda: 2 * 1024**3,
            ),
            inference_mode=nullcontext,
        )
        agent = FakeAgent()
        agents = {"jev_task": agent}
        model_ids = {"jev_task": "decider-4b"}
        encoders = {"jev_task": "FakeFamily:decider-4b"}
        caches = {"jev_task": {}}
        normalize_fn = lambda req: [req]

        payload = {"state": "one two three four", "questions": {"action": {"type": "choice"}}}
        count1, p1, b1, hit1 = _count_jev_tokens(
            agent, payload, caches["jev_task"], normalize_request_fn=normalize_fn
        )
        count2, p2, b2, hit2 = _count_jev_tokens(
            agent, payload, caches["jev_task"], normalize_request_fn=normalize_fn
        )
        self.assertEqual((count1, p1, b1, hit1), (5, 4, 1, False))
        self.assertEqual((count2, p2, b2, hit2), (5, 4, 1, True))
        self.assertEqual(agent.family.encode_calls, 1)

        with patch.dict(os.environ, {"MC_JEV_MAX_INPUT_TOKENS": "4"}):
            over = _handle_jev_worker_message(
                {"op": "jev", "request_id": "over-1", "role": "task", "payload": payload},
                agents=agents,
                jev_model_ids=model_ids,
                jev_encoders=encoders,
                token_count_caches=caches,
                normalize_request_fn=normalize_fn,
                torch_module=fake_torch,
            )
        self.assertFalse(over["ok"])
        self.assertEqual(over["http_status"], 400)
        self.assertEqual(over["status"], "context_over_budget")
        self.assertEqual(over["model"], "decider-4b")
        self.assertEqual(over["encoder"], "FakeFamily:decider-4b")
        self.assertEqual(over["metrics"]["input_tokens"], 5)
        self.assertEqual(over["max_input_tokens"], 4)
        self.assertEqual(agent.systemone_calls, 0)

        with patch.dict(os.environ, {"MC_JEV_MAX_INPUT_TOKENS": "10"}):
            ok_resp = _handle_jev_worker_message(
                {"op": "jev", "request_id": "ok-1", "role": "task", "payload": payload},
                agents=agents,
                jev_model_ids=model_ids,
                jev_encoders=encoders,
                token_count_caches=caches,
                normalize_request_fn=normalize_fn,
                torch_module=fake_torch,
            )
        self.assertTrue(ok_resp["ok"])
        self.assertEqual(ok_resp["http_status"], 200)
        self.assertEqual(ok_resp["choice"], "a0")
        self.assertEqual(ok_resp["model"], "decider-4b")
        self.assertEqual(ok_resp["encoder"], "FakeFamily:decider-4b")
        self.assertEqual(agent.systemone_calls, 1)

        batch_resp = _handle_jev_worker_message(
            {
                "op": "jev_count",
                "request_id": "cnt-1",
                "role": "task",
                "payload": {"requests": [payload, {"state": "one two", "questions": {"action": {}}}]},
            },
            agents=agents,
            jev_model_ids=model_ids,
            jev_encoders=encoders,
            token_count_caches=caches,
            normalize_request_fn=normalize_fn,
        )
        self.assertTrue(batch_resp["ok"])
        self.assertEqual([r["input_tokens"] for r in batch_resp["results"]], [5, 3])
        self.assertTrue(batch_resp["results"][0]["token_count_cache_hit"])
        self.assertFalse(batch_resp["results"][1]["token_count_cache_hit"])


def fake_decider_modules(constructions=None):
    """Minimal decider package so adapter tests run without the 4B dependency."""
    class FakeTokenizer:
        def encode(self, text, add_special_tokens=False):
            return [1] * len(str(text))

    class Example:
        def __init__(self, context, qs, task="infer"):
            self.context, self.qs, self.task = context, qs, task

    class Q:
        def __init__(self, text, options, gold=0):
            self.text, self.options, self.gold = text, options, gold

    def render_state(state):
        return state if isinstance(state, str) else json.dumps(state)

    def render_question(spec):
        criteria = spec.get("criteria") or {}
        return {"question": spec.get("instructions", ""), "options": [f"{key}: {value}" for key, value in criteria.items()],
                "names": list(criteria), "type": spec.get("type", "choice")}

    def plan_rows(rendered, isolated):
        rows = [{"question": item["question"], "options": item["options"]} for item in rendered.values()]
        return rows, [(key, "list", index, 1) for index, key in enumerate(rendered)]

    def unique_tokens(items):
        ids = [item["ids"] for item in items]
        if len(ids) < 2:
            return sum(len(row) for row in ids)
        lcp, short = 0, min(len(row) for row in ids)
        while lcp < short and all(row[lcp] == ids[0][lcp] for row in ids):
            lcp += 1
        return lcp + sum(len(row) - lcp for row in ids)

    def build(example, tokenizer, rng=None, max_options=255, max_ctx_tokens=32768, layout="state_first", chat=None):
        ids = list(tokenizer.encode("Context:\n" + example.context, add_special_tokens=False)[:max_ctx_tokens])
        for question in example.qs:
            ids += tokenizer.encode("\n\nQuestion: " + question.text + "\nOptions:", add_special_tokens=False)
            for option in question.options:
                ids += tokenizer.encode("\n(" + option + ")", add_special_tokens=False)
            ids += tokenizer.encode("\nAnswer: (", add_special_tokens=False)
        return {"ids": ids, "slots": [len(ids) - 1], "golds": [-1],
                "nopts": [len(example.qs[0].options)], "perms": [list(range(len(example.qs[0].options)))]}

    class FakeDecider:
        def __init__(self, path, device=None, **kwargs):
            if constructions is not None:
                constructions.append((str(path), device))
            self.path = str(path)
            self.m = SimpleNamespace(tok=FakeTokenizer())
            self.isolated_levels = True
            self.schema_first = False
            self.layout = "plain"
            self.chat = None
            self.calls = []

        def system_one(self, state, questions):
            self.calls.append((state, questions))
            return {"model": "decider-4b-v2.1",
                    "answers": {"action": {"type": "choice", "choice": "a1",
                                           "probabilities": {"a0": 0.2, "a1": 0.8}}},
                    "usage": {"input_tokens": 7}}

    return {
        "decider": SimpleNamespace(),
        "decider.infer": SimpleNamespace(Decider=FakeDecider, Example=Example, Q=Q),
        "decider.prompt": SimpleNamespace(MAX_OPTIONS=255, build=build),
        "decider.systemone": SimpleNamespace(plan_rows=plan_rows, render_question=render_question,
                                            render_state=render_state, unique_tokens=unique_tokens),
    }


FAKE_TORCH = SimpleNamespace(
    cuda=SimpleNamespace(synchronize=lambda: None, reset_peak_memory_stats=lambda: None,
                         max_memory_allocated=lambda: 0, max_memory_reserved=lambda: 0),
    inference_mode=nullcontext,
)


class DeciderAgentAdapterTest(TestCase):
    def payload(self):
        return {"state": json.dumps({"self": {"hp": 20}, "facilities": []}),
                "questions": {"action": {"type": "choice", "instructions": "Pick one",
                                         "criteria": {"a0": "check", "a1": "wait"}}}}

    def decider_directory(self, root):
        directory = Path(root) / "decider-4b"
        directory.mkdir()
        (directory / "decider_config.json").write_text("{}", encoding="utf-8")
        return directory

    def test_directory_dispatch_loads_one_decider_and_reports_its_family(self):
        constructions = []
        modules = fake_decider_modules(constructions)
        with tempfile.TemporaryDirectory() as tmp:
            directory = self.decider_directory(tmp)
            with patch.dict(sys.modules, modules):
                agents, by_directory = _load_jev_agents({"jev_task": str(directory), "jev_nav": str(directory)})
                self.assertIs(agents["jev_task"], agents["jev_nav"])
                self.assertEqual(len(constructions), 1)
                self.assertEqual(list(by_directory), [str(directory)])
                self.assertEqual(_resolve_jev_encoder_id(agents["jev_task"], str(directory)),
                                 "DeciderFamily:decider-4b")
                empty = Path(tmp) / "empty"
                empty.mkdir()
                with self.assertRaises(FileNotFoundError):
                    _load_jev_agent(str(empty))
                (empty / "tinyjev.json").write_text("{}", encoding="utf-8")
                tinyjev = SimpleNamespace(load=lambda path, **kwargs: ("tinyjev", path, kwargs["device"]))
                with patch.dict(sys.modules, {"tinyjev": tinyjev}):
                    self.assertEqual(_load_jev_agent(str(empty), device="cuda"),
                                     ("tinyjev", str(empty), "cuda"))

    def test_systemone_returns_raw_choice_key_and_full_probabilities(self):
        modules = fake_decider_modules()
        with tempfile.TemporaryDirectory() as tmp:
            directory = self.decider_directory(tmp)
            patcher = patch.dict(sys.modules, modules)
            patcher.start()
            self.addCleanup(patcher.stop)
            adapter = _load_jev_agent(str(directory), device="cuda")
        response = _handle_jev_worker_message(
            {"op": "jev", "request_id": "dec-1", "role": "task", "payload": self.payload()},
            agents={"jev_task": adapter},
            jev_model_ids={"jev_task": "decider-4b"},
            jev_encoders={"jev_task": "DeciderFamily:decider-4b"},
            token_count_caches={"jev_task": {}},
            torch_module=FAKE_TORCH,
        )
        self.assertTrue(response["ok"])
        self.assertEqual(response["status"], "completed")
        self.assertEqual(response["choice"], "a1")
        self.assertEqual(response["probabilities"], {"a0": 0.2, "a1": 0.8})
        self.assertEqual(response["answers"]["action"]["choice"], "a1")
        self.assertEqual(response["model"], "decider-4b")
        self.assertEqual(response["encoder"], "DeciderFamily:decider-4b")
        self.assertEqual(response["metrics"]["input_tokens"],
                         len("Context:\n" + self.payload()["state"]) + response["metrics"]["question_branch_tokens"])

    def test_token_counts_match_the_prompt_prefix_and_are_cached(self):
        modules = fake_decider_modules()
        with tempfile.TemporaryDirectory() as tmp:
            directory = self.decider_directory(tmp)
            patcher = patch.dict(sys.modules, modules)
            patcher.start()
            self.addCleanup(patcher.stop)
            adapter = _load_jev_agent(str(directory), device="cuda")
        payload = self.payload()
        cache = {}
        total, prefix, branch, hit = _count_jev_tokens(adapter, payload, cache)
        self.assertFalse(hit)
        self.assertEqual(prefix, len("Context:\n" + payload["state"]))
        self.assertEqual(total, prefix + branch)
        self.assertGreater(branch, 0)
        self.assertEqual(_count_jev_tokens(adapter, payload, cache), (total, prefix, branch, True))

        with patch.dict(os.environ, {"MC_JEV_MAX_INPUT_TOKENS": str(total - 1)}):
            over = _handle_jev_worker_message(
                {"op": "jev", "request_id": "over-2", "role": "task", "payload": payload},
                agents={"jev_task": adapter},
                jev_model_ids={"jev_task": "decider-4b"},
                jev_encoders={"jev_task": "DeciderFamily:decider-4b"},
                token_count_caches={"jev_task": {}},
                torch_module=FAKE_TORCH,
            )
        self.assertFalse(over["ok"])
        self.assertEqual(over["status"], "context_over_budget")
        self.assertEqual(over["metrics"]["input_tokens"], total)
        self.assertEqual(over["metrics"]["state_prefix_tokens"], prefix)
        self.assertEqual(over["metrics"]["question_branch_tokens"], branch)

        batch = _handle_jev_worker_message(
            {"op": "jev_count", "request_id": "cnt-2", "role": "task",
             "payload": {"requests": [payload, payload]}},
            agents={"jev_task": adapter},
            jev_model_ids={"jev_task": "decider-4b"},
            jev_encoders={"jev_task": "DeciderFamily:decider-4b"},
            token_count_caches={"jev_task": {}},
        )
        self.assertTrue(batch["ok"])
        self.assertEqual([row["input_tokens"] for row in batch["results"]], [total, total])
        self.assertEqual([row["state_prefix_tokens"] for row in batch["results"]], [prefix, prefix])
        self.assertEqual([row["question_branch_tokens"] for row in batch["results"]], [branch, branch])
        self.assertFalse(batch["results"][0]["token_count_cache_hit"])
        self.assertTrue(batch["results"][1]["token_count_cache_hit"])


def _index_rows(data, key):
    if not key:
        return data
    head, rest = key[0], key[1:]
    if isinstance(head, int):
        return _index_rows(data[head], rest)
    if isinstance(head, slice):
        return [_index_rows(item, rest) for item in data[head]]
    raise TypeError(f"unsupported index {head!r}")


class _FakeTensor:
    """Minimal nested-list tensor covering the slicing the planner helpers use."""

    def __init__(self, data):
        self.data = data
        self.dtype = "int64"
        self.device = "cpu"

    @property
    def shape(self):
        shape, node = [], self.data
        while isinstance(node, list):
            shape.append(len(node))
            node = node[0] if node else None
        return tuple(shape)

    def __getitem__(self, key):
        if not isinstance(key, tuple):
            key = (key,)
        return _FakeTensor(_index_rows(self.data, key))

    def item(self):
        node = self.data
        while isinstance(node, list):
            node = node[0]
        return node

    def tolist(self):
        def flatten(node):
            if not isinstance(node, list):
                return [node]
            result = []
            for item in node:
                result.extend(flatten(item))
            return result
        return flatten(self.data)


class _FakeCuda:
    @staticmethod
    def synchronize():
        return None

    @staticmethod
    def reset_peak_memory_stats():
        return None


class _FakeTorch:
    cuda = _FakeCuda

    @staticmethod
    def inference_mode():
        return nullcontext()

    @staticmethod
    def ones(shape, dtype=None, device=None):
        return _FakeTensor([[1] * shape[1] for _ in range(shape[0])])

    @staticmethod
    def tensor(data, dtype=None, device=None):
        return _FakeTensor(data)

    @staticmethod
    def cat(tensors, dim=-1):
        assert dim == -1
        return _FakeTensor([sum((list(t.data[0]) for t in tensors), [])])

    @staticmethod
    def argmax(tensor, dim=-1):
        values = tensor.data[0]
        return _FakeTensor([[max(range(len(values)), key=lambda i: values[i])]])


class _GreedyWordModel:
    """next token = (sum(all seen tokens) + 1) % vocab, like a tiny greedy LM."""

    def __init__(self, vocab=8):
        self.vocab = vocab
        self.chunk_lengths = []

    def __call__(self, *, input_ids, attention_mask, past_key_values=None, use_cache=True):
        assert use_cache is True
        tokens = list(past_key_values or []) + list(input_ids.tolist())
        self.chunk_lengths.append(input_ids.shape[-1])
        nxt = (sum(tokens) + 1) % self.vocab
        logits = [0.0] * self.vocab
        logits[nxt] = 1.0
        return SimpleNamespace(
            past_key_values=tokens, logits=_FakeTensor([[logits]])
        )


def _reference_greedy(prompt, output_tokens, vocab):
    tokens = list(prompt)
    for _ in range(output_tokens):
        tokens.append((sum(tokens) + 1) % vocab)
    return tokens[len(prompt):]


class ChunkedPrefillTest(TestCase):
    def setUp(self):
        self.prompt = [1, 2, 3, 4, 5, 6, 7]
        self.input_ids = _FakeTensor([self.prompt])
        self.attention_mask = _FakeTensor([[1] * len(self.prompt)])

    def test_chunked_prefill_keeps_the_kv_cache_and_matches_whole_prompt_greedy(self):
        model = _GreedyWordModel()
        prefill = _prefill_in_chunks(
            model, self.input_ids, self.attention_mask,
            chunk_tokens=3, torch=_FakeTorch,
        )
        self.assertFalse(prefill["cancelled"])
        self.assertEqual(model.chunk_lengths, [3, 3])
        self.assertEqual(prefill["past_key_values"], self.prompt[:-1])
        decoded = _decode_greedy(
            model, self.input_ids, self.attention_mask, prefill["past_key_values"],
            torch=_FakeTorch, output_tokens=4, force_length=True, eos_token_id=None,
        )
        self.assertEqual(decoded["output_ids"], _reference_greedy(self.prompt, 4, 8))
        self.assertFalse(decoded["cancelled"])
        self.assertIsNotNone(decoded["first_token_ns"])

    def test_prefill_yields_between_chunks_and_cancels_without_decoding(self):
        yields = []

        def yield_once():
            yields.append(1)
            return 1, 100

        model = _GreedyWordModel()
        prefill = _prefill_in_chunks(
            model, self.input_ids, self.attention_mask,
            chunk_tokens=2, torch=_FakeTorch, yield_for_jev=yield_once,
        )
        self.assertEqual(model.chunk_lengths, [2, 2, 2])
        self.assertEqual(prefill["yield_count"], 3)
        self.assertEqual(prefill["yield_total_ns"], 300)

        cancelled_model = _GreedyWordModel()
        calls = {"count": 0}

        def cancel_after_first_chunk():
            calls["count"] += 1
            return calls["count"] > 1

        cancelled = _prefill_in_chunks(
            cancelled_model, self.input_ids, self.attention_mask,
            chunk_tokens=2, torch=_FakeTorch,
            should_cancel=cancel_after_first_chunk,
        )
        self.assertTrue(cancelled["cancelled"])
        self.assertEqual(len(cancelled_model.chunk_lengths), 2)

    def test_cancel_before_first_decode_token_reports_cancelled(self):
        decoded = _decode_greedy(
            _GreedyWordModel(), self.input_ids, self.attention_mask, self.prompt[:-1],
            torch=_FakeTorch, output_tokens=4, force_length=True, eos_token_id=None,
            should_cancel=lambda: True,
        )
        self.assertTrue(decoded["cancelled"])
        self.assertEqual(decoded["output_ids"], [])
        self.assertIsNone(decoded["first_token_ns"])

    def test_yield_helper_skips_when_survival_lane_is_idle(self):
        class Flag:
            def __init__(self, value):
                self.value = value

            def is_set(self):
                return self.value

            def wait(self, timeout=None):
                return True

        idle = Flag(False)
        waiting = Flag(False)
        self.assertEqual(_yield_for_jev(_FakeTorch, waiting, idle, Flag(False)), (0, 0))
        waiting.value = True
        count, elapsed_ns = _yield_for_jev(
            _FakeTorch, waiting, Flag(True), Flag(False)
        )
        self.assertEqual(count, 1)
        self.assertGreaterEqual(elapsed_ns, 0)


class _FakeProcess:
    def __init__(self, *, exits_on_join=True, killable=True):
        self.pid = 1234
        self.exitcode = 0
        self.alive = True
        self.exits_on_join = exits_on_join
        self.killable = killable
        self.calls = []

    def is_alive(self):
        return self.alive

    def join(self, timeout=None):
        self.calls.append(("join", timeout))
        if self.exits_on_join:
            self.alive = False

    def terminate(self):
        self.calls.append(("terminate",))

    def kill(self):
        self.calls.append(("kill",))
        if self.killable:
            self.alive = False

    def close(self):
        if self.alive:
            raise ValueError("process is still running")
        self.calls.append(("close",))


class GatewayShutdownCleanupTest(TestCase):
    def _gateway(self, planner, jev):
        gateway = object.__new__(Gateway)
        gateway._shutdown_status = None
        gateway._shutdown_started = False
        gateway._stop = Event()
        gateway.pause_j_ev = Event()
        gateway._server = None
        gateway._server_thread = None
        gateway._dispatcher = None
        gateway._planner_ready = True
        gateway._jev_ready = True
        gateway._planner_connection = None
        gateway._jev_connection = None
        gateway._planner_process = planner
        gateway._jev_process = jev
        gateway._planner_cancel = object()
        gateway._planner_cancel_requested_ns = object()
        gateway._jev_waiting = object()
        gateway._jev_idle = object()
        gateway.phase = object()
        return gateway

    def test_shutdown_joins_before_terminating_and_drops_shared_references(self):
        planner, jev = _FakeProcess(), _FakeProcess()
        gateway = self._gateway(planner, jev)
        status = gateway.shutdown()
        self.assertEqual(status["status"], "stopped")
        self.assertTrue(status["ok"])
        self.assertEqual(status["pids"], {"planner": 1234, "jev": 1234})
        for process in (planner, jev):
            kinds = [call[0] for call in process.calls]
            self.assertEqual(kinds[0], "join", "workers must get a cooperative exit window")
            self.assertIn("close", kinds, "process.close() must release descriptors")
            self.assertNotIn("terminate", kinds)
        self.assertIsNone(gateway._planner_process)
        self.assertIsNone(gateway._jev_process)
        self.assertIsNone(gateway._jev_waiting)
        self.assertIsNone(gateway._jev_idle)
        self.assertIsNone(gateway._planner_cancel)
        self.assertIsNone(gateway.phase)
        self.assertEqual(gateway.shutdown_status["status"], "stopped")

    def test_shutdown_escalates_a_hung_worker_but_still_closes_cleanly(self):
        planner, jev = _FakeProcess(exits_on_join=False, killable=False), _FakeProcess()
        gateway = self._gateway(planner, jev)
        status = gateway.shutdown()
        kinds = [call[0] for call in planner.calls]
        self.assertIn("terminate", kinds)
        self.assertIn("kill", kinds)
        self.assertEqual(kinds.count("kill"), 1)
        self.assertEqual(kinds[-1], "join", "the final join confirms the kill")
        self.assertNotIn("close", kinds, "a live process must not be closed")
        self.assertFalse(status["ok"])
        self.assertEqual(status["status"], "stop_failed")


def _dummy_shutdown_worker(connection):
    """Child that exits on the shutdown message and releases its shared handles."""
    while True:
        try:
            message = connection.recv()
        except EOFError:
            break
        if message.get("op") == "shutdown":
            break
    connection.close()


_DUMMY_GATEWAY_SCRIPT = """
import json
from multiprocessing import get_context
from model_concurrency_gateway import Gateway, SharedPhase
import test_model_concurrency_gateway as helper


class DummyGateway(Gateway):
    def _start_workers(self):
        ctx = get_context("spawn")
        self.phase = SharedPhase(ctx)
        self._planner_cancel = ctx.Event()
        self._planner_cancel_requested_ns = ctx.Value("q", 0, lock=True)
        self._jev_waiting = ctx.Event()
        self._jev_idle = ctx.Event()
        self._jev_idle.set()
        self.pause_j_ev = ctx.Event()
        parent, child = ctx.Pipe(duplex=True)
        process = ctx.Process(target=helper._dummy_shutdown_worker, args=(child,))
        process.start()
        child.close()
        self._planner_process = process
        self._planner_connection = parent
        self._jev_process = None
        self._jev_connection = None
        self._planner_ready = True
        self._jev_ready = True


gateway = DummyGateway(".", enable_planner=True)
print(json.dumps(gateway.shutdown()))
"""


class GatewaySubprocessShutdownTest(TestCase):
    def test_gateway_exit_releases_shared_semaphores_without_tracker_warnings(self):
        repository = Path(__file__).resolve().parents[2]
        tools_dir = repository / "tools"
        environment = os.environ.copy()
        environment["PYTHONPATH"] = os.pathsep.join(
            [str(repository), str(tools_dir), str(tools_dir / "test")]
        )
        completed = subprocess.run(
            [sys.executable, "-c", _DUMMY_GATEWAY_SCRIPT],
            cwd=repository,
            capture_output=True,
            text=True,
            timeout=180,
            env=environment,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertNotIn("leaked semaphore", completed.stderr)
        self.assertIn('"status": "stopped"', completed.stdout)
