"""Two-process local model gateway for 4B and TinyJev.

The HTTP server runs in this process and never imports PyTorch. Worker A owns
Qwen3.5-4B, Worker B owns the TinyJev weights, and communication uses
multiprocessing pipes. Import this module to use ``Gateway(root)`` as a context
manager.
"""
from __future__ import annotations

import argparse
import atexit
from concurrent.futures import Future, TimeoutError as FutureTimeoutError
import ctypes
from dataclasses import dataclass, field
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import itertools
import json
import multiprocessing
import os
from pathlib import Path
import queue
import select
import signal
import socket
import sys
import threading
import time
import traceback
from typing import Any
from uuid import uuid4


PLANNER_PATH = "/api/v1/chat/completions"
JEV_PATH = "/api/alpha/decisions"
JEV_TOKEN_COUNT_PATH = "/api/alpha/tokens"
HEALTH_PATH = "/health"
CANCEL_PATH = "/cancel"

PLANNER_MODEL_ID = "Qwen3.5-4B"
JEV_MODEL_ID = "TinyJev-AnkitAI-0.6B"
JEV_DIRECTORY = "TinyJev-AnkitAI-0.6B"
PLANNER_DIRECTORY = "Qwen3.5-4B"

LANE_PRIORITY = {"survival": 0, "navigation": 1, "task": 2}
ROLE_INSTANCE = {"task": "jev_task", "nav": "jev_nav"}
DEFAULT_REQUEST_TIMEOUT_MS = 30_000
MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024
TOKEN_COUNT_CACHE_LIMIT = 256

os.environ.setdefault("USE_TF", "0")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")


def _now_ns() -> int:
    return time.perf_counter_ns()


def _elapsed_ms(start_ns: int | None, end_ns: int | None) -> float | None:
    if start_ns is None or end_ns is None:
        return None
    return (end_ns - start_ns) / 1_000_000


def _sha256_json(value: Any) -> str:
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _set_parent_death_signal(parent_pid: int) -> None:
    if not sys.platform.startswith("linux"):
        return
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGTERM) != 0:
        error = ctypes.get_errno()
        raise OSError(error, "prctl(PR_SET_PDEATHSIG) failed")
    if os.getppid() != parent_pid:
        os.kill(os.getpid(), signal.SIGTERM)


def _resolve_model_identity(
    directory: str | os.PathLike[str],
    explicit_id: str | None = None,
    *,
    default: str | None = None,
) -> str:
    if explicit_id is not None and str(explicit_id).strip():
        return str(explicit_id).strip()
    name = Path(directory).name
    if name and name not in {".", ".."}:
        return name
    if default:
        return default
    return str(directory)


def _read_model_metadata(directory: str | os.PathLike[str]) -> dict[str, Any]:
    config_path = Path(directory) / "config.json"
    try:
        raw = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if not isinstance(raw, dict):
        return {}
    metadata: dict[str, Any] = {}
    for key in ("model_type", "architectures", "max_position_embeddings", "vocab_size"):
        value = raw.get(key)
        if value not in (None, "", []):
            metadata[key] = value
    return metadata


def _parse_optional_positive_int(name: str) -> int | None:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return None
    value = int(raw)
    if value <= 0:
        raise ValueError(f"{name} must be a positive integer")
    return value


def _resolve_jev_encoder_id(agent: Any, directory: str | os.PathLike[str]) -> str:
    explicit = getattr(agent, "encoder_family", None)
    if explicit:
        family_name = str(explicit)
    else:
        family = getattr(agent, "family", None)
        family_name = type(family).__name__ if family is not None else type(agent).__name__
    dir_name = Path(directory).name or str(directory)
    return f"{family_name}:{dir_name}"


class _KeepOptionOrder:
    """Stand-in RNG for decider.prompt.build: counting must not shuffle option letters."""

    def shuffle(self, items: Any) -> None:
        return None

    def sample(self, items: list, count: int) -> list:
        return items[:count]


class _DeciderAgentAdapter:
    """TinyJev-shaped adapter over decider.infer.Decider (TypeSafe state + questions protocol).

    ``system_one`` already speaks the gateway's ``{state, questions}`` wire format: every
    Choice answer carries the original criteria key in ``choice`` and the full
    ``probabilities`` map, which the worker forwards unchanged. ``count_tokens`` replays
    decider's own prompt build so the reported state prefix plus question branch equals
    ``usage.input_tokens`` to the token (verified on decider-4b v2.1).
    """

    encoder_family = "DeciderFamily"

    def __init__(self, decider: Any, directory: str | os.PathLike[str]):
        self.decider = decider
        self.directory = str(directory)
        self.model = getattr(getattr(decider, "m", None), "lm", None)

    def systemone(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self.decider.system_one(payload.get("state", ""), payload.get("questions") or {})

    def count_tokens(self, payload: dict[str, Any]) -> tuple[int, int]:
        from decider.infer import Example, Q
        from decider.prompt import MAX_OPTIONS, build
        from decider.systemone import plan_rows, render_question, render_state, unique_tokens

        decider = self.decider
        tokenizer = getattr(getattr(decider, "m", None), "tok", None)
        if tokenizer is None:
            raise ValueError("decider tokenizer is unavailable")
        questions = payload.get("questions") or {}
        rendered = {key: render_question(value) for key, value in questions.items()}
        rows, _index = plan_rows(rendered, bool(getattr(decider, "isolated_levels", False)))
        if not rows:
            return 0, 0
        context = render_state(payload.get("state", ""))
        layout = "schema_first" if getattr(decider, "schema_first", False) else "state_first"
        chat = getattr(decider, "chat", None)
        max_state_tokens = 32768
        items = [
            build(
                Example(context, [Q(row["question"], list(row["options"]), 0)]),
                tokenizer,
                _KeepOptionOrder(),
                max_options=MAX_OPTIONS,
                max_ctx_tokens=max_state_tokens,
                layout=layout,
                chat=chat,
            )
            for row in rows
        ]
        total = unique_tokens(items)
        if layout != "state_first":
            # Schema-first puts the question blocks in front; the server has no state prefix.
            return 0, total
        prefix = len(
            tokenizer.encode("Context:\n" + context, add_special_tokens=False)[:max_state_tokens]
        )
        if chat is not None:
            prefix += len(chat.head)
        return prefix, max(0, total - prefix)


def _load_jev_agent(directory: str | os.PathLike[str], *, device: str = "cuda") -> Any:
    path = Path(directory)
    if (path / "tinyjev.json").is_file():
        import tinyjev

        return tinyjev.load(str(path), backend="torch", device=device)
    if (path / "decider_config.json").is_file():
        from decider.infer import Decider

        return _DeciderAgentAdapter(Decider(str(path), device=device), path)
    raise FileNotFoundError(
        f"{path} holds neither tinyjev.json nor decider_config.json; "
        "point MC_JEV_MODEL_DIR at a TinyJev or decider checkpoint"
    )


def _load_jev_agents(
    jev_directories: dict[str, str], *, device: str = "cuda"
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Load one agent per distinct directory so jev_task and jev_nav share 4B weights."""
    by_directory = {
        directory: _load_jev_agent(directory, device=device)
        for directory in dict.fromkeys(jev_directories.values())
    }
    agents = {
        instance: by_directory[directory]
        for instance, directory in jev_directories.items()
    }
    return agents, by_directory


def _agent_parameter_dtypes(agent: Any) -> list[str] | None:
    model = getattr(getattr(agent, "backbone", None), "model", None) or getattr(
        agent, "model", None
    )
    parameters = getattr(model, "parameters", None)
    if not callable(parameters):
        return None
    try:
        return sorted({str(parameter.dtype) for parameter in parameters()})
    except Exception:
        return None


def _resolve_model_root(
    root: str | os.PathLike[str],
    *,
    enable_planner: bool = True,
    jev_directory_name: str = JEV_DIRECTORY,
    planner_directory_name: str = PLANNER_DIRECTORY,
) -> Path:
    requested = Path(root).expanduser().resolve()
    candidates = [
        requested,
        requested / "mc-models",
        Path.home() / "mc-models",
    ]
    for candidate in candidates:
        try:
            jev = candidate / jev_directory_name
            planner = candidate / planner_directory_name
        except TypeError:
            continue
        if enable_planner:
            if planner.is_dir() and jev.is_dir():
                return candidate
        elif jev.is_dir():
            return candidate
    return requested


def _env_flag(name: str, default: bool = False) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int) -> int:
    value = os.environ.get(name)
    if value is None:
        return default
    try:
        return int(value)
    except ValueError:
        return default


JE_YIELD_MAX_WAIT_S = 0.3


def _yield_for_jev(torch: Any, jev_waiting: Any, jev_idle: Any, cancel_event: Any) -> tuple[int, int]:
    """Let the high-priority survival lane preempt between prefill chunks."""
    if not jev_waiting.is_set():
        return 0, 0
    started_ns = _now_ns()
    torch.cuda.synchronize()
    deadline = time.monotonic() + JE_YIELD_MAX_WAIT_S
    while (
        jev_waiting.is_set()
        and not jev_idle.is_set()
        and time.monotonic() < deadline
        and not cancel_event.is_set()
    ):
        jev_idle.wait(timeout=0.01)
    return 1, _now_ns() - started_ns


def _prefill_in_chunks(
    model: Any,
    input_ids: Any,
    attention_mask: Any,
    *,
    chunk_tokens: int,
    torch: Any,
    should_cancel: Any = lambda: False,
    yield_for_jev: Any = None,
) -> dict[str, Any]:
    """Feed prompt[:-1] through the model in chunks, keeping the KV cache.

    The last prompt token stays for the first decode step so the model's own
    generate-equivalent path produces the first logits (Qwen3.5 mixes recurrent
    state with KV cache; handing the cache over at a chunk boundary keeps that
    state incremental instead of re-running the whole prompt).
    """
    past_key_values = None
    prompt_length = int(input_ids.shape[-1])
    start = 0
    end_limit = max(0, prompt_length - 1)
    yield_count = 0
    yield_total_ns = 0
    while start < end_limit:
        end = min(end_limit, start + chunk_tokens)
        output = model(
            input_ids=input_ids[:, start:end],
            attention_mask=attention_mask[:, :end],
            past_key_values=past_key_values,
            use_cache=True,
        )
        past_key_values = output.past_key_values
        start = end
        if should_cancel():
            return {
                "past_key_values": past_key_values,
                "cancelled": True,
                "yield_count": yield_count,
                "yield_total_ns": yield_total_ns,
            }
        if yield_for_jev is not None:
            count, total_ns = yield_for_jev()
            yield_count += count
            yield_total_ns += total_ns
    return {
        "past_key_values": past_key_values,
        "cancelled": False,
        "yield_count": yield_count,
        "yield_total_ns": yield_total_ns,
    }


def _decode_greedy(
    model: Any,
    input_ids: Any,
    attention_mask: Any,
    past_key_values: Any,
    *,
    torch: Any,
    output_tokens: int,
    force_length: bool,
    eos_token_id: int | None,
    yield_stride: int = 0,
    should_cancel: Any = lambda: False,
    yield_for_jev: Any = None,
    on_first_token: Any = None,
) -> dict[str, Any]:
    """Greedy decode over the handed-over cache (the chunked-prefill path).

    `model.generate` does not accept a pre-filled cache on every transformers
    build, so the chunked path steps the model directly; greedy logits make it
    equivalent to the untouched generate() path.
    """
    generated: list[int] = []
    first_token_ns = None
    cancellation_observed_ns = None
    yield_count = 0
    yield_total_ns = 0
    next_input = input_ids[:, -1:]
    mask = attention_mask
    past = past_key_values
    for step in range(output_tokens):
        if should_cancel():
            cancellation_observed_ns = _now_ns()
            break
        output = model(
            input_ids=next_input,
            attention_mask=mask,
            past_key_values=past,
            use_cache=True,
        )
        past = output.past_key_values
        token_tensor = torch.argmax(output.logits[:, -1, :], dim=-1)
        token = int(token_tensor.item())
        generated.append(token)
        if first_token_ns is None:
            torch.cuda.synchronize()
            first_token_ns = _now_ns()
            if on_first_token is not None:
                on_first_token()
        if not force_length and eos_token_id is not None and token == eos_token_id:
            break
        if (
            yield_stride > 0
            and (step + 1) % yield_stride == 0
            and yield_for_jev is not None
        ):
            count, total_ns = yield_for_jev()
            yield_count += count
            yield_total_ns += total_ns
        next_input = torch.tensor(
            [[token]], dtype=input_ids.dtype, device=input_ids.device
        )
        mask = torch.cat(
            [mask, torch.ones((1, 1), dtype=mask.dtype, device=mask.device)],
            dim=-1,
        )
    return {
        "output_ids": generated,
        "cancelled": cancellation_observed_ns is not None,
        "first_token_ns": first_token_ns,
        "cancellation_observed_ns": cancellation_observed_ns,
        "yield_count": yield_count,
        "yield_total_ns": yield_total_ns,
        "finished_ns": _now_ns(),
    }


class SharedPhase:
    """Small process-shared string value with the multiprocessing.Value API."""

    _capacity = 16

    def __init__(self, context: multiprocessing.context.BaseContext):
        self._storage = context.Array(ctypes.c_char, self._capacity, lock=True)
        self.value = "idle"

    @property
    def value(self) -> str:
        raw = self._storage.value
        if isinstance(raw, bytes):
            return raw.decode("ascii")
        return str(raw)

    @value.setter
    def value(self, value: str) -> None:
        if value not in {"idle", "prefill", "decode"}:
            raise ValueError(f"unsupported planner phase: {value}")
        encoded = value.encode("ascii")
        if len(encoded) >= self._capacity:
            raise ValueError("planner phase is too long")
        self._storage.value = encoded


@dataclass
class PlannerJob:
    request_id: str
    payload: dict[str, Any]
    received_ns: int
    future: Future = field(default_factory=Future)
    local_cancel: threading.Event = field(default_factory=threading.Event)
    dispatch_ns: int | None = None


@dataclass
class JevJob:
    request_id: str
    sequence: int
    payload: dict[str, Any]
    lane: str
    role: str
    timeout_ms: int
    received_ns: int
    enqueued_ns: int
    deadline_ns: int
    planner_phase_at_enqueue: str
    op: str = "jev"
    future: Future = field(default_factory=Future)
    cancelled: threading.Event = field(default_factory=threading.Event)
    dequeued_ns: int | None = None
    dispatch_ns: int | None = None
    planner_phase: str | None = None


def _planner_worker(
    connection: Any,
    planner_directory: str,
    phase: SharedPhase,
    cancel_event: Any,
    cancel_requested_ns: Any,
    jev_waiting: Any,
    jev_idle: Any,
    parent_pid: int,
    planner_model_id: str = PLANNER_MODEL_ID,
) -> None:
    _set_parent_death_signal(parent_pid)
    atexit.register(lambda: connection.close())
    try:
        import torch
        from transformers import (
            AutoModelForCausalLM,
            AutoModelForImageTextToText,
            AutoTokenizer,
            StoppingCriteria,
            StoppingCriteriaList,
        )
        from model_kernels import verify

        torch.manual_seed(0)
        torch.set_num_threads(4)
        load_started_ns = _now_ns()
        directory = Path(planner_directory)
        config = json.loads((directory / "config.json").read_text(encoding="utf-8"))
        metadata = _read_model_metadata(directory)
        kernel_report = None
        if _env_flag("MC_4B_VERIFY_KERNELS"):
            verify_id = (
                PLANNER_MODEL_ID
                if config.get("model_type") == "qwen3_5"
                else planner_model_id
            )
            kernel_report = verify({"id": verify_id})
        tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True)
        loader = (
            AutoModelForImageTextToText
            if config.get("model_type") == "qwen3_5"
            else AutoModelForCausalLM
        )
        model = loader.from_pretrained(
            directory,
            local_files_only=True,
            dtype=torch.bfloat16,
            device_map="cuda:0",
            attn_implementation="sdpa",
        ).eval()
        torch.cuda.synchronize()
        load_finished_ns = _now_ns()
        parameter_dtypes = sorted({str(parameter.dtype) for parameter in model.parameters()})
        del config
        del loader
        connection.send(
            {
                "type": "ready",
                "model": planner_model_id,
                "directory": str(directory),
                "load_ms": _elapsed_ms(load_started_ns, load_finished_ns),
                "parameter_dtypes": parameter_dtypes,
                "metadata": metadata,
                "kernels": kernel_report,
                "timestamps": {
                    "load_started_ns": load_started_ns,
                    "load_finished_ns": load_finished_ns,
                },
            }
        )
    except Exception as error:
        connection.send(
            {
                "type": "fatal",
                "worker": "planner",
                "error": f"{type(error).__name__}: {error}",
                "traceback": traceback.format_exc(),
            }
        )
        connection.close()
        return

    while True:
        try:
            message = connection.recv()
        except EOFError:
            break
        if message.get("op") == "shutdown":
            break
        if message.get("op") != "planner":
            request_id = message.get("request_id")
            connection.send(
                {
                    "type": "result",
                    "request_id": request_id,
                    "ok": False,
                    "status": "error",
                    "http_status": 400,
                    "error": f"unsupported worker operation: {message.get('op')!r}",
                }
            )
            continue

        request_id = str(message["request_id"])
        payload = message["payload"]
        worker_received_ns = _now_ns()
        generate_started_ns: int | None = None
        model_started_ns: int | None = None
        prefill_finished_ns: int | None = None
        first_token_ns: int | None = None
        inference_finished_ns: int | None = None
        output_sent_ns: int | None = None
        cancellation_observed_ns: int | None = None
        yield_count = 0
        yield_total_ns = 0
        prompt_ids: list[int] = []
        output_ids: list[int] = []
        output_text = ""
        cancelled = False
        peak_allocated_gib: float | None = None
        peak_reserved_gib: float | None = None

        try:
            messages = payload["messages"]
            if not isinstance(messages, list) or not messages:
                raise ValueError("messages must be a non-empty list")
            output_tokens = int(payload["output_tokens"])
            if output_tokens <= 0:
                raise ValueError("output_tokens must be positive")
            force_length = bool(payload.get("force_length", True))
            yield_stride = int(payload.get("yield_stride", 1))
            if yield_stride < 0:
                raise ValueError("yield_stride must be non-negative")
            # 512-token chunks are the measured throughput sweet spot: the 1 h acceptance
            # completed in 28.7 min at 105 planner calls. 256 doubled the chunk overhead
            # (44 calls in 60 min, timeout), so keep 512 and document the survival tail.
            prefill_chunk_tokens = int(
                payload.get(
                    "prefill_chunk_tokens",
                    _env_int("MC_4B_PREFILL_CHUNK_TOKENS", 512),
                )
            )
            if prefill_chunk_tokens < 0:
                raise ValueError("prefill_chunk_tokens must be non-negative")

            generate_started_ns = _now_ns()
            encoding = tokenizer.apply_chat_template(
                messages,
                tokenize=True,
                return_dict=True,
                return_tensors="pt",
                add_generation_prompt=True,
                enable_thinking=False,
            )
            input_ids = encoding["input_ids"].to("cuda:0")
            attention_mask = encoding.get("attention_mask")
            if attention_mask is None:
                attention_mask = torch.ones_like(input_ids)
            else:
                attention_mask = attention_mask.to("cuda:0")
            prompt_ids = input_ids[0].tolist()
            encoder_finished_ns = _now_ns()
            prompt_length = input_ids.shape[-1]
            if payload.get("max_input_tokens") and prompt_length > payload["max_input_tokens"]:
                raise ValueError("planner input exceeds the token limit")

            class BridgeCriteria(StoppingCriteria):
                def __init__(self) -> None:
                    super().__init__()
                    self.step = 0
                    self.first_token_seen = False

                def __call__(self, current_ids: Any, scores: Any, **kwargs: Any) -> bool:
                    nonlocal cancellation_observed_ns
                    nonlocal first_token_ns
                    nonlocal prefill_finished_ns
                    nonlocal yield_count
                    nonlocal yield_total_ns

                    self.step += 1
                    if cancel_event.is_set():
                        cancellation_observed_ns = _now_ns()
                        return True
                    if not self.first_token_seen:
                        torch.cuda.synchronize()
                        first_token_ns = _now_ns()
                        prefill_finished_ns = first_token_ns
                        phase.value = "decode"
                        self.first_token_seen = True
                    if (
                        yield_stride > 0
                        and self.step % yield_stride == 0
                        and jev_waiting.is_set()
                    ):
                        started_ns = _now_ns()
                        torch.cuda.synchronize()
                        wait_deadline = time.monotonic() + 0.3
                        while (
                            jev_waiting.is_set()
                            and not jev_idle.is_set()
                            and time.monotonic() < wait_deadline
                            and not cancel_event.is_set()
                        ):
                            jev_idle.wait(timeout=0.01)
                        yield_count += 1
                        yield_total_ns += _now_ns() - started_ns
                    if cancel_event.is_set():
                        cancellation_observed_ns = _now_ns()
                        return True
                    return False

            phase.value = "prefill"
            torch.cuda.synchronize()
            torch.cuda.reset_peak_memory_stats()
            torch.cuda.synchronize()
            model_started_ns = _now_ns()
            chunked_prefill = (
                yield_stride > 0
                and prefill_chunk_tokens > 0
                and prompt_length > prefill_chunk_tokens
            )
            if chunked_prefill:
                with torch.inference_mode():
                    prefill = _prefill_in_chunks(
                        model,
                        input_ids,
                        attention_mask,
                        chunk_tokens=prefill_chunk_tokens,
                        torch=torch,
                        should_cancel=cancel_event.is_set,
                        yield_for_jev=lambda: _yield_for_jev(
                            torch, jev_waiting, jev_idle, cancel_event
                        ),
                    )
                yield_count += prefill["yield_count"]
                yield_total_ns += prefill["yield_total_ns"]
                if prefill["cancelled"]:
                    cancellation_observed_ns = _now_ns()
                    inference_finished_ns = cancellation_observed_ns
                    output_ids = []
                    output_text = ""
                else:

                    def mark_first_token() -> None:
                        nonlocal first_token_ns
                        nonlocal prefill_finished_ns
                        first_token_ns = _now_ns()
                        prefill_finished_ns = first_token_ns
                        phase.value = "decode"

                    with torch.inference_mode():
                        decoded = _decode_greedy(
                            model,
                            input_ids,
                            attention_mask,
                            prefill["past_key_values"],
                            torch=torch,
                            output_tokens=output_tokens,
                            force_length=force_length,
                            eos_token_id=tokenizer.eos_token_id,
                            yield_stride=yield_stride,
                            should_cancel=cancel_event.is_set,
                            yield_for_jev=lambda: _yield_for_jev(
                                torch, jev_waiting, jev_idle, cancel_event
                            ),
                            on_first_token=mark_first_token,
                        )
                    yield_count += decoded["yield_count"]
                    yield_total_ns += decoded["yield_total_ns"]
                    cancellation_observed_ns = decoded["cancellation_observed_ns"]
                    first_token_ns = decoded["first_token_ns"]
                    output_ids = decoded["output_ids"]
                    output_text = tokenizer.decode(output_ids, skip_special_tokens=True)
                torch.cuda.synchronize()
                inference_finished_ns = inference_finished_ns or _now_ns()
            else:
                stopping = BridgeCriteria()
                generation_kwargs = {
                    "do_sample": False,
                    "use_cache": True,
                    "max_new_tokens": output_tokens,
                    "pad_token_id": tokenizer.pad_token_id or tokenizer.eos_token_id,
                    "stopping_criteria": StoppingCriteriaList([stopping]),
                }
                if force_length:
                    generation_kwargs["min_new_tokens"] = output_tokens
                with torch.inference_mode():
                    generated = model.generate(
                        input_ids=input_ids,
                        attention_mask=attention_mask,
                        **generation_kwargs,
                    )
                torch.cuda.synchronize()
                inference_finished_ns = _now_ns()
                output_ids = generated[0, prompt_length:].tolist()
                output_text = tokenizer.decode(output_ids, skip_special_tokens=True)
            output_sent_ns = _now_ns()
            peak_allocated_gib = torch.cuda.max_memory_allocated() / 1024**3
            peak_reserved_gib = torch.cuda.max_memory_reserved() / 1024**3
            cancelled = cancellation_observed_ns is not None
            generated_tokens = len(output_ids)
            total_ms = _elapsed_ms(generate_started_ns, inference_finished_ns)
            ttft_ms = _elapsed_ms(generate_started_ns, first_token_ns)
            decode_active_s = (
                ((inference_finished_ns - first_token_ns - yield_total_ns) / 1_000_000_000)
                if first_token_ns is not None and not cancelled
                else None
            )
            decode_tokens_per_second = (
                (generated_tokens - 1) / decode_active_s
                if decode_active_s is not None and decode_active_s > 0 and generated_tokens > 1
                else None
            )
            effective_tokens_per_second = (
                generated_tokens / (total_ms / 1000)
                if total_ms is not None and total_ms > 0
                else None
            )
            finish_reason = "cancelled" if cancelled else ("length" if force_length else "stop")
            planner_cancel_requested_ns = int(cancel_requested_ns.value) or None
            result = {
                "type": "result",
                "request_id": request_id,
                "ok": True,
                "status": "cancelled" if cancelled else "completed",
                "http_status": 200,
                "model": planner_model_id,
                "worker": "planner",
                "timestamps": {
                    "worker_received_ns": worker_received_ns,
                    "inference_started_ns": generate_started_ns,
                    "tokenization_finished_ns": encoder_finished_ns,
                    "model_started_ns": model_started_ns,
                    "prefill_finished_ns": prefill_finished_ns,
                    "first_token_ns": first_token_ns,
                    "cancellation_observed_ns": cancellation_observed_ns,
                    "inference_finished_ns": inference_finished_ns,
                    "output_encoded_ns": output_sent_ns,
                },
                "metrics": {
                    "model_infer_ms": total_ms,
                    "planner_ttft_ms": ttft_ms,
                    "planner_decode_tok_s": decode_tokens_per_second,
                    "effective_tok_s": effective_tokens_per_second,
                    "planner_yield_count": yield_count,
                    "planner_yield_total_ms": yield_total_ns / 1_000_000,
                    "generated_tokens": generated_tokens,
                    "force_length": force_length,
                    "yield_stride": yield_stride,
                    "yield_enabled": yield_stride > 0,
                    "chunked_prefill": chunked_prefill,
                    "prefill_chunk_tokens": prefill_chunk_tokens,
                    "cancel_to_ready_ms": _elapsed_ms(
                        planner_cancel_requested_ns, inference_finished_ns
                    ),
                    "peak_allocated_gib": peak_allocated_gib,
                    "peak_reserved_gib": peak_reserved_gib,
                },
                "output": {
                    "role": "assistant",
                    "content": output_text.strip(),
                    "text": output_text,
                    "finish_reason": finish_reason,
                    "prompt_tokens": len(prompt_ids),
                    "completion_tokens": generated_tokens,
                    "total_tokens": len(prompt_ids) + generated_tokens,
                    "prompt_ids": prompt_ids,
                    "output_ids": output_ids,
                    "prompt_ids_sha256": _sha256_json(prompt_ids),
                    "output_ids_sha256": _sha256_json(output_ids),
                    "output_sha256": hashlib.sha256(output_text.encode("utf-8")).hexdigest(),
                },
            }
        except Exception as error:
            inference_finished_ns = _now_ns()
            result = {
                "type": "result",
                "request_id": request_id,
                "ok": False,
                "status": "error",
                "http_status": 500,
                "model": planner_model_id,
                "worker": "planner",
                "error": f"{type(error).__name__}: {error}",
                "traceback": traceback.format_exc(),
                "timestamps": {
                    "worker_received_ns": worker_received_ns,
                    "inference_started_ns": generate_started_ns,
                    "model_started_ns": model_started_ns,
                    "prefill_finished_ns": prefill_finished_ns,
                    "first_token_ns": first_token_ns,
                    "cancellation_observed_ns": cancellation_observed_ns,
                    "inference_finished_ns": inference_finished_ns,
                },
                "metrics": {
                    "model_infer_ms": _elapsed_ms(generate_started_ns, inference_finished_ns),
                    "planner_yield_count": yield_count,
                    "planner_yield_total_ms": yield_total_ns / 1_000_000,
                },
                "output": {
                    "prompt_ids": prompt_ids,
                    "output_ids": output_ids,
                    "text": output_text,
                },
            }
        try:
            connection.send(result)
        except (BrokenPipeError, EOFError, OSError):
            break

    connection.close()


def _count_jev_tokens(
    agent: Any,
    payload: dict[str, Any],
    token_count_cache: dict[str, tuple[int, int]],
    *,
    normalize_request_fn: Any | None = None,
) -> tuple[int, int, int, bool]:
    encode_payload = {
        key: value for key, value in payload.items() if key in {"state", "questions"}
    }
    cache_key = hashlib.sha256(
        json.dumps(
            encode_payload,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    cached = token_count_cache.get(cache_key)
    if cached is not None:
        state_prefix_tokens, question_branch_tokens = cached
        return (
            state_prefix_tokens + question_branch_tokens,
            state_prefix_tokens,
            question_branch_tokens,
            True,
        )
    count_tokens = getattr(agent, "count_tokens", None)
    if callable(count_tokens):
        state_prefix_tokens, question_branch_tokens = count_tokens(encode_payload)
    else:
        if normalize_request_fn is None:
            from tinyjev.agent import normalize_request as normalize_request_fn

        normalized = normalize_request_fn(encode_payload)[0]
        encoded = agent.family.encode(normalized)
        if len(encoded.rows) != 1:
            raise ValueError("TinyJev tokenization must produce one row")
        state_prefix_tokens = len(encoded.prefix)
        question_branch_tokens = len(encoded.rows[0])
    if len(token_count_cache) >= TOKEN_COUNT_CACHE_LIMIT:
        token_count_cache.pop(next(iter(token_count_cache)))
    token_count_cache[cache_key] = (
        state_prefix_tokens,
        question_branch_tokens,
    )
    return (
        state_prefix_tokens + question_branch_tokens,
        state_prefix_tokens,
        question_branch_tokens,
        False,
    )


def _handle_jev_worker_message(
    message: dict[str, Any],
    *,
    agents: dict[str, Any],
    jev_model_ids: dict[str, str],
    jev_encoders: dict[str, str | None],
    token_count_caches: dict[str, dict[str, tuple[int, int]]],
    normalize_request_fn: Any | None = None,
    torch_module: Any | None = None,
    max_input_tokens: int | None = None,
) -> dict[str, Any]:
    op = message.get("op")
    if op not in {"jev", "jev_count"}:
        return {
            "type": "result",
            "request_id": message.get("request_id"),
            "ok": False,
            "status": "error",
            "http_status": 400,
            "error": f"unsupported worker operation: {op!r}",
        }

    request_id = str(message["request_id"])
    role = message["role"]
    instance_name = ROLE_INSTANCE[role]
    agent = agents[instance_name]
    model_id = jev_model_ids.get(instance_name, JEV_MODEL_ID)
    encoder_id = jev_encoders.get(instance_name)
    cache = token_count_caches.setdefault(instance_name, {})
    raw_payload = message["payload"]
    worker_received_ns = _now_ns()
    inference_started_ns: int | None = None
    inference_finished_ns: int | None = None
    token_count_started_ns: int | None = None
    token_count_finished_ns: int | None = None
    try:
        if op == "jev_count":
            token_count_started_ns = _now_ns()
            if "requests" in raw_payload:
                requests_list = raw_payload.get("requests")
                if (
                    not isinstance(requests_list, list)
                    or not requests_list
                    or not all(isinstance(item, dict) for item in requests_list)
                ):
                    return {
                        "type": "result",
                        "request_id": request_id,
                        "ok": False,
                        "status": "invalid_request",
                        "http_status": 400,
                        "model": model_id,
                        "encoder": encoder_id,
                        "worker": instance_name,
                        "role": role,
                        "error": "requests must be a non-empty list of objects",
                    }
                counted = [
                    _count_jev_tokens(
                        agent,
                        item,
                        cache,
                        normalize_request_fn=normalize_request_fn,
                    )
                    for item in requests_list
                ]
                token_count_finished_ns = _now_ns()
                return {
                    "type": "result",
                    "request_id": request_id,
                    "ok": True,
                    "status": "completed",
                    "http_status": 200,
                    "model": model_id,
                    "encoder": encoder_id,
                    "worker": instance_name,
                    "role": role,
                    "results": [
                        {
                            "input_tokens": count,
                            "state_prefix_tokens": prefix_tokens,
                            "question_branch_tokens": branch_tokens,
                            "token_count_cache_hit": cache_hit,
                        }
                        for count, prefix_tokens, branch_tokens, cache_hit in counted
                    ],
                    "timestamps": {
                        "worker_received_ns": worker_received_ns,
                        "token_count_started_ns": token_count_started_ns,
                        "token_count_finished_ns": token_count_finished_ns,
                    },
                    "metrics": {
                        "model_infer_ms": None,
                        "token_count_ms": _elapsed_ms(
                            token_count_started_ns, token_count_finished_ns
                        ),
                    },
                }

            (
                input_tokens,
                state_prefix_tokens,
                question_branch_tokens,
                token_cache_hit,
            ) = _count_jev_tokens(
                agent,
                raw_payload,
                cache,
                normalize_request_fn=normalize_request_fn,
            )
            token_count_finished_ns = _now_ns()
            return {
                "type": "result",
                "request_id": request_id,
                "ok": True,
                "status": "completed",
                "http_status": 200,
                "model": model_id,
                "encoder": encoder_id,
                "worker": instance_name,
                "role": role,
                "input_tokens": input_tokens,
                "state_prefix_tokens": state_prefix_tokens,
                "question_branch_tokens": question_branch_tokens,
                "token_count_cache_hit": token_cache_hit,
                "timestamps": {
                    "worker_received_ns": worker_received_ns,
                    "token_count_started_ns": token_count_started_ns,
                    "token_count_finished_ns": token_count_finished_ns,
                },
                "metrics": {
                    "model_infer_ms": None,
                    "token_count_ms": _elapsed_ms(
                        token_count_started_ns, token_count_finished_ns
                    ),
                    "input_tokens": input_tokens,
                    "state_prefix_tokens": state_prefix_tokens,
                    "question_branch_tokens": question_branch_tokens,
                    "token_count_cache_hit": token_cache_hit,
                },
            }

        payload = {
            key: value for key, value in raw_payload.items() if key in {"state", "questions"}
        }
        payload["model"] = model_id
        token_count_started_ns = _now_ns()
        (
            input_tokens,
            state_prefix_tokens,
            question_branch_tokens,
            token_cache_hit,
        ) = _count_jev_tokens(
            agent,
            payload,
            cache,
            normalize_request_fn=normalize_request_fn,
        )
        token_count_finished_ns = _now_ns()
        budget_limit = (
            max_input_tokens
            if max_input_tokens is not None
            else _parse_optional_positive_int("MC_JEV_MAX_INPUT_TOKENS")
        )
        if budget_limit is not None and input_tokens > budget_limit:
            return {
                "type": "result",
                "request_id": request_id,
                "ok": False,
                "status": "context_over_budget",
                "http_status": 400,
                "model": model_id,
                "encoder": encoder_id,
                "worker": instance_name,
                "role": role,
                "error": f"input_tokens ({input_tokens}) exceeds limit ({budget_limit})",
                "max_input_tokens": budget_limit,
                "timestamps": {
                    "worker_received_ns": worker_received_ns,
                    "token_count_started_ns": token_count_started_ns,
                    "token_count_finished_ns": token_count_finished_ns,
                    "inference_started_ns": None,
                    "inference_finished_ns": None,
                },
                "metrics": {
                    "model_infer_ms": None,
                    "input_tokens": input_tokens,
                    "state_prefix_tokens": state_prefix_tokens,
                    "question_branch_tokens": question_branch_tokens,
                    "token_count_cache_hit": token_cache_hit,
                    "max_input_tokens": budget_limit,
                },
                "choice": None,
                "probabilities": None,
                "answers": None,
                "output": None,
            }

        if torch_module is None:
            import torch as torch_module

        torch_module.cuda.synchronize()
        torch_module.cuda.reset_peak_memory_stats()
        torch_module.cuda.synchronize()
        inference_started_ns = _now_ns()
        with torch_module.inference_mode():
            native_output = agent.systemone(payload)
        torch_module.cuda.synchronize()
        inference_finished_ns = _now_ns()
        choice: Any = None
        probabilities: Any = None
        try:
            answers = native_output["answers"]
            answer = answers.get("action") or answers.get("next_action")
            if answer is None and answers:
                answer = next(iter(answers.values()))
            choice = answer.get("choice")
            probabilities = answer.get("probabilities")
        except (AttributeError, KeyError, StopIteration, TypeError):
            pass
        return {
            "type": "result",
            "request_id": request_id,
            "ok": True,
            "status": "completed",
            "http_status": 200,
            "model": model_id,
            "encoder": encoder_id,
            "worker": instance_name,
            "role": role,
            "timestamps": {
                "worker_received_ns": worker_received_ns,
                "token_count_started_ns": token_count_started_ns,
                "token_count_finished_ns": token_count_finished_ns,
                "inference_started_ns": inference_started_ns,
                "inference_finished_ns": inference_finished_ns,
            },
            "metrics": {
                "model_infer_ms": _elapsed_ms(
                    inference_started_ns, inference_finished_ns
                ),
                "model_reported_ms": _native_model_ms(native_output),
                "input_tokens": input_tokens,
                "state_prefix_tokens": state_prefix_tokens,
                "question_branch_tokens": question_branch_tokens,
                "token_count_cache_hit": token_cache_hit,
                "peak_allocated_gib": torch_module.cuda.max_memory_allocated() / 1024**3,
                "peak_reserved_gib": torch_module.cuda.max_memory_reserved() / 1024**3,
            },
            "answers": native_output.get("answers"),
            "choice": choice,
            "probabilities": probabilities,
            "output": native_output,
        }
    except Exception as error:
        inference_finished_ns = _now_ns()
        return {
            "type": "result",
            "request_id": request_id,
            "ok": False,
            "status": "error",
            "http_status": 500,
            "model": model_id,
            "encoder": encoder_id,
            "worker": instance_name,
            "role": role,
            "error": f"{type(error).__name__}: {error}",
            "traceback": traceback.format_exc(),
            "timestamps": {
                "worker_received_ns": worker_received_ns,
                "token_count_started_ns": token_count_started_ns,
                "token_count_finished_ns": token_count_finished_ns,
                "inference_started_ns": inference_started_ns,
                "inference_finished_ns": inference_finished_ns,
            },
            "metrics": {
                "model_infer_ms": _elapsed_ms(
                    inference_started_ns, inference_finished_ns
                ),
            },
        }


def _jev_worker(
    connection: Any,
    jev_directories: dict[str, str],
    jev_waiting: Any,
    jev_idle: Any,
    parent_pid: int,
    jev_model_ids: dict[str, str] | None = None,
) -> None:
    _set_parent_death_signal(parent_pid)
    atexit.register(lambda: connection.close())
    try:
        import torch
        from tinyjev.agent import normalize_request

        torch.manual_seed(0)
        torch.set_num_threads(4)
        _parse_optional_positive_int("MC_JEV_MAX_INPUT_TOKENS")
        load_started_ns = _now_ns()
        agents, by_directory = _load_jev_agents(jev_directories)
        resolved_model_ids = {
            instance: (
                jev_model_ids[instance]
                if jev_model_ids and jev_model_ids.get(instance)
                else _resolve_model_identity(directory, default=JEV_MODEL_ID)
            )
            for instance, directory in jev_directories.items()
        }
        jev_encoders = {
            instance: _resolve_jev_encoder_id(agents[instance], directory)
            for instance, directory in jev_directories.items()
        }
        parameter_dtypes = {
            instance: _agent_parameter_dtypes(agents[instance])
            for instance in jev_directories
        }
        metadata = {
            instance: _read_model_metadata(directory)
            for instance, directory in jev_directories.items()
        }
        torch.cuda.synchronize()
        load_finished_ns = _now_ns()
        by_directory_cache: dict[str, dict[str, tuple[int, int]]] = {
            directory: {} for directory in by_directory
        }
        token_count_caches: dict[str, dict[str, tuple[int, int]]] = {
            instance: by_directory_cache[directory]
            for instance, directory in jev_directories.items()
        }
        connection.send(
            {
                "type": "ready",
                "model": resolved_model_ids.get("jev_task", JEV_MODEL_ID),
                "models": resolved_model_ids,
                "encoders": jev_encoders,
                "directories": jev_directories,
                "load_ms": _elapsed_ms(load_started_ns, load_finished_ns),
                "instances": len(by_directory),
                "parameter_dtypes": parameter_dtypes,
                "metadata": metadata,
                "timestamps": {
                    "load_started_ns": load_started_ns,
                    "load_finished_ns": load_finished_ns,
                },
            }
        )
    except Exception as error:
        connection.send(
            {
                "type": "fatal",
                "worker": "jev",
                "error": f"{type(error).__name__}: {error}",
                "traceback": traceback.format_exc(),
            }
        )
        connection.close()
        return

    while True:
        try:
            message = connection.recv()
        except EOFError:
            break
        if message.get("op") == "shutdown":
            break
        result = _handle_jev_worker_message(
            message,
            agents=agents,
            jev_model_ids=resolved_model_ids,
            jev_encoders=jev_encoders,
            token_count_caches=token_count_caches,
            normalize_request_fn=normalize_request,
            torch_module=torch,
        )
        try:
            connection.send(result)
        except (BrokenPipeError, EOFError, OSError):
            break

    jev_waiting.clear()
    jev_idle.set()
    connection.close()


def _native_model_ms(native_output: Any) -> Any:
    if not isinstance(native_output, dict):
        return None
    execution = native_output.get("execution")
    if not isinstance(execution, dict):
        return None
    return execution.get("model_ms")


class GatewayHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    protocol_version = "HTTP/1.1"

    def __init__(self, address: tuple[str, int], gateway: "Gateway"):
        self.gateway = gateway
        super().__init__(address, GatewayRequestHandler)


class GatewayRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format_string: str, *args: Any) -> None:
        if _env_flag("MC_GATEWAY_ACCESS_LOG"):
            super().log_message(format_string, *args)

    def do_GET(self) -> None:
        if self.path == HEALTH_PATH:
            self._send_json(200, self.server.gateway.health())
            return
        self._send_json(404, {"ok": False, "error": "not_found"})

    def do_POST(self) -> None:
        received_ns = _now_ns()
        try:
            payload = self._read_json()
        except ValueError as error:
            self._send_json(400, {"ok": False, "error": str(error)})
            return

        if self.path == PLANNER_PATH:
            openai_format = "output_tokens" not in payload
            if openai_format:
                max_tokens = payload.get("max_tokens", payload.get("max_completion_tokens", 128))
                if type(max_tokens) is not int or max_tokens < 1:
                    self._send_json(400, {"error": {"message": "max_tokens must be a positive integer"}})
                    return
                payload["output_tokens"] = min(128, max_tokens)
                payload["force_length"] = False
                payload["yield_stride"] = int(_env_flag("MC_4B_YIELD_FOR_JEV"))
                payload["max_input_tokens"] = 1024
            result = self.server.gateway._handle_planner_http(
                self, payload, received_ns
            )
            if result is not None:
                status = result.get("http_status", 200)
                if openai_format and result.get("status") == "completed":
                    output = result["output"]
                    result = {
                        "id": result["request_id"],
                        "object": "chat.completion",
                        "created": int(time.time()),
                        "model": result["model"],
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": output["content"]},
                                     "finish_reason": output["finish_reason"]}],
                        "usage": {key: output[key] for key in ("prompt_tokens", "completion_tokens", "total_tokens")},
                    }
                self._send_json(status, result)
            return
        if self.path == JEV_PATH:
            result = self.server.gateway._handle_jev_http(
                self, payload, received_ns
            )
            if result is not None:
                self._send_json(result.get("http_status", 200), result)
            return
        if self.path == JEV_TOKEN_COUNT_PATH:
            result = self.server.gateway._handle_jev_count_http(
                self, payload, received_ns
            )
            if result is not None:
                self._send_json(result.get("http_status", 200), result)
            return
        if self.path == CANCEL_PATH:
            result = self.server.gateway.cancel(payload.get("request_id"))
            self._send_json(result.get("http_status", 200), result)
            return
        if self.path == HEALTH_PATH:
            self._send_json(
                405, {"ok": False, "error": "method_not_allowed", "allow": "GET"}
            )
            return
        self._send_json(404, {"ok": False, "error": "not_found"})

    def _read_json(self) -> dict[str, Any]:
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            raise ValueError("Content-Length is required")
        try:
            length = int(length_header)
        except ValueError as error:
            raise ValueError("invalid Content-Length") from error
        if length < 0 or length > MAX_REQUEST_BODY_BYTES:
            raise ValueError("request body is too large")
        raw = self.rfile.read(length)
        try:
            value = json.loads(raw)
        except (json.JSONDecodeError, UnicodeDecodeError) as error:
            raise ValueError("request body must be valid JSON") from error
        if not isinstance(value, dict):
            raise ValueError("request body must be a JSON object")
        return value

    def _send_json(self, status_code: int, value: Any) -> None:
        encoded = json.dumps(
            value,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
            default=str,
        ).encode("utf-8")
        try:
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            self.wfile.write(encoded)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.close_connection = True


class Gateway:
    """Run the threaded HTTP gateway and spawned GPU model workers."""

    def __init__(
        self,
        root: str | os.PathLike[str],
        *,
        pause_j_ev: Any | None = None,
        startup_timeout_seconds: float | None = None,
        enable_planner: bool | None = None,
        planner_model_dir: str | os.PathLike[str] | None = None,
        jev_model_dir: str | os.PathLike[str] | None = None,
        planner_model_id: str | None = None,
        jev_model_id: str | None = None,
    ):
        self.root = Path(root).expanduser().resolve()
        self._planner_enabled = (
            not _env_flag("MC_GATEWAY_DISABLE_PLANNER", False)
            if enable_planner is None
            else bool(enable_planner)
        )
        self._planner_model_dir_override = (
            os.fspath(planner_model_dir) if planner_model_dir is not None else None
        )
        self._jev_model_dir_override = (
            os.fspath(jev_model_dir) if jev_model_dir is not None else None
        )
        self._planner_model_id_override = planner_model_id
        self._jev_model_id_override = jev_model_id
        jev_dir_hint = (
            self._jev_model_dir_override
            or os.environ.get("MC_JEV_MODEL_DIR")
            or os.environ.get("MC_JEV_TASK_MODEL_DIR")
        )
        jev_dir_name = (
            Path(jev_dir_hint).name
            if jev_dir_hint and not Path(jev_dir_hint).expanduser().is_absolute()
            else JEV_DIRECTORY
        )
        self.model_root = _resolve_model_root(
            self.root,
            enable_planner=self._planner_enabled,
            jev_directory_name=jev_dir_name or JEV_DIRECTORY,
        )
        self._planner_model_id = _resolve_model_identity(
            self._planner_model_dir_override
            or os.environ.get("MC_PLANNER_MODEL_DIR")
            or PLANNER_DIRECTORY,
            self._planner_model_id_override or os.environ.get("MC_PLANNER_MODEL_ID"),
            default=PLANNER_MODEL_ID,
        )
        default_jev_id = _resolve_model_identity(
            jev_dir_hint or JEV_DIRECTORY,
            self._jev_model_id_override or os.environ.get("MC_JEV_MODEL_ID"),
            default=JEV_MODEL_ID,
        )
        self._jev_model_ids: dict[str, str] = {
            instance: default_jev_id for instance in ROLE_INSTANCE.values()
        }
        self._jev_encoders: dict[str, str | None] = {
            instance: None for instance in ROLE_INSTANCE.values()
        }
        self._jev_directories: dict[str, str] = {}
        self._jev_active_op: str | None = None

        self._ctx = multiprocessing.get_context("spawn")
        self.phase = SharedPhase(self._ctx)
        self._planner_cancel = self._ctx.Event()
        self._planner_cancel_requested_ns = self._ctx.Value("q", 0, lock=True)
        self._jev_waiting = self._ctx.Event()
        self._jev_idle = self._ctx.Event()
        self._jev_idle.set()
        self.pause_j_ev = pause_j_ev if pause_j_ev is not None else self._ctx.Event()

        self._planner_connection: Any | None = None
        self._jev_connection: Any | None = None
        self._planner_process: Any | None = None
        self._jev_process: Any | None = None
        self._planner_load: dict[str, Any] | None = None
        self._jev_load: dict[str, Any] | None = None
        self._planner_ready = False
        self._jev_ready = False

        self._planner_lock = threading.Lock()
        self._planner_state_lock = threading.Lock()
        self._planner_jobs: dict[str, PlannerJob] = {}
        self._planner_current_id: str | None = None
        self._planner_busy = False
        self._last_cancelled_planner: dict[str, Any] | None = None

        self._jev_queue: queue.PriorityQueue[tuple[int, int, JevJob]] = (
            queue.PriorityQueue()
        )
        self._jev_sequence = itertools.count()
        self._jev_pending_lock = threading.Lock()
        self._jev_pending: dict[str, JevJob] = {}
        self._jev_active_id: str | None = None
        self._jev_active_lane: str | None = None
        self._jev_busy = False

        self._stop = threading.Event()
        self._dispatcher: threading.Thread | None = None
        self._server: GatewayHTTPServer | None = None
        self._server_thread: threading.Thread | None = None
        self._shutdown_started = False
        self._shutdown_status: dict[str, Any] | None = None

        timeout = startup_timeout_seconds
        if timeout is None:
            timeout = float(os.environ.get("MC_GATEWAY_STARTUP_TIMEOUT", "1800"))
        self._startup_timeout_seconds = timeout
        try:
            self._start_workers()
            self._start_server()
        except Exception:
            self.shutdown()
            raise

    @property
    def url(self) -> str:
        if self._server is None:
            raise RuntimeError("gateway HTTP server is not running")
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    @property
    def pids(self) -> dict[str, int | None]:
        return {
            "planner": self._planner_process.pid
            if self._planner_process is not None
            else None,
            "jev": self._jev_process.pid if self._jev_process is not None else None,
        }

    @property
    def shutdown_status(self) -> dict[str, Any] | None:
        return self._shutdown_status

    def __enter__(self) -> "Gateway":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        self.shutdown()
        return False

    def _resolve_model_path(self, raw: str | os.PathLike[str]) -> str:
        path = Path(raw).expanduser()
        if not path.is_absolute():
            under_root = (self.model_root / path).resolve()
            if under_root.is_dir():
                return str(under_root)
        return str(path.resolve())

    def _resolve_planner_configuration(self) -> tuple[str, str]:
        raw_dir = (
            self._planner_model_dir_override
            or os.environ.get("MC_PLANNER_MODEL_DIR")
            or str(self.model_root / PLANNER_DIRECTORY)
        )
        planner_directory = self._resolve_model_path(raw_dir)
        planner_model_id = _resolve_model_identity(
            planner_directory,
            self._planner_model_id_override or os.environ.get("MC_PLANNER_MODEL_ID"),
            default=PLANNER_MODEL_ID,
        )
        return planner_directory, planner_model_id

    def _resolve_jev_configuration(self) -> tuple[dict[str, str], dict[str, str]]:
        default_jev_dir = (
            self._jev_model_dir_override
            or os.environ.get("MC_JEV_MODEL_DIR")
            or os.environ.get("MC_JEV_TASK_MODEL_DIR")
            or str(self.model_root / JEV_DIRECTORY)
        )
        jev_directories: dict[str, str] = {}
        jev_model_ids: dict[str, str] = {}
        for instance in ROLE_INSTANCE.values():
            env_dir = os.environ.get(f"MC_{instance.upper()}_MODEL_DIR")
            resolved_dir = self._resolve_model_path(env_dir or default_jev_dir)
            jev_directories[instance] = resolved_dir
            explicit_id = (
                os.environ.get(f"MC_{instance.upper()}_MODEL_ID")
                or self._jev_model_id_override
                or os.environ.get("MC_JEV_MODEL_ID")
            )
            jev_model_ids[instance] = _resolve_model_identity(
                resolved_dir, explicit_id, default=JEV_MODEL_ID
            )
        return jev_directories, jev_model_ids

    def _start_workers(self) -> None:
        jev_directories, jev_model_ids = self._resolve_jev_configuration()
        self._jev_directories = jev_directories
        self._jev_model_ids = jev_model_ids
        parent_pid = os.getpid()

        if self._planner_enabled:
            planner_directory, planner_model_id = self._resolve_planner_configuration()
            self._planner_model_id = planner_model_id
            planner_parent, planner_child = self._ctx.Pipe(duplex=True)
            self._planner_connection = planner_parent
            self._planner_process = self._ctx.Process(
                target=_planner_worker,
                name="mc-planner-worker",
                args=(
                    planner_child,
                    planner_directory,
                    self.phase,
                    self._planner_cancel,
                    self._planner_cancel_requested_ns,
                    self._jev_waiting,
                    self._jev_idle,
                    parent_pid,
                    planner_model_id,
                ),
            )
            self._planner_process.start()
            planner_child.close()
            time.sleep(2.0)

        jev_parent, jev_child = self._ctx.Pipe(duplex=True)
        self._jev_connection = jev_parent
        self._jev_process = self._ctx.Process(
            target=_jev_worker,
            name="mc-jev-worker",
            args=(
                jev_child,
                jev_directories,
                self._jev_waiting,
                self._jev_idle,
                parent_pid,
                jev_model_ids,
            ),
        )
        self._jev_process.start()
        jev_child.close()

        deadline = time.monotonic() + self._startup_timeout_seconds
        if self._planner_enabled:
            self._planner_load = self._wait_for_ready(
                self._planner_process,
                self._planner_connection,
                "planner",
                deadline,
            )
            self._planner_ready = True
        self._jev_load = self._wait_for_ready(
            self._jev_process,
            self._jev_connection,
            "jev",
            deadline,
        )
        if isinstance(self._jev_load, dict):
            loaded_models = self._jev_load.get("models")
            if isinstance(loaded_models, dict):
                for instance, model_id in loaded_models.items():
                    if instance in self._jev_model_ids and model_id:
                        self._jev_model_ids[instance] = str(model_id)
            loaded_encoders = self._jev_load.get("encoders")
            if isinstance(loaded_encoders, dict):
                for instance, encoder_id in loaded_encoders.items():
                    if instance in self._jev_encoders:
                        self._jev_encoders[instance] = encoder_id
        self._jev_ready = True

        self._dispatcher = threading.Thread(
            target=self._jev_dispatcher,
            name="mc-jev-priority-dispatcher",
            daemon=True,
        )
        self._dispatcher.start()

    def _wait_for_ready(
        self,
        process: Any,
        connection: Any,
        worker_name: str,
        deadline: float,
    ) -> dict[str, Any]:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"{worker_name} worker did not become ready in time")
            if connection.poll(min(0.25, remaining)):
                try:
                    message = connection.recv()
                except EOFError as error:
                    raise RuntimeError(
                        f"{worker_name} worker exited during startup"
                    ) from error
                if message.get("type") == "ready":
                    return message
                raise RuntimeError(
                    f"{worker_name} worker startup failed: {message.get('error')}\n"
                    f"{message.get('traceback', '')}"
                )
            if not process.is_alive():
                raise RuntimeError(
                    f"{worker_name} worker exited during startup with code {process.exitcode}"
                )

    def _start_server(self) -> None:
        self._server = GatewayHTTPServer(("127.0.0.1", 0), self)
        self._server_thread = threading.Thread(
            target=self._server.serve_forever,
            name="mc-gateway-http",
            daemon=True,
        )
        self._server_thread.start()

    def health(self) -> dict[str, Any]:
        with self._planner_state_lock:
            planner_request_id = self._planner_current_id
            planner_busy = self._planner_busy
            last_cancelled = self._last_cancelled_planner
        with self._jev_pending_lock:
            jev_queue_length = len(self._jev_pending)
            jev_active_request_id = self._jev_active_id
            jev_active_lane = self._jev_active_lane
        planner_alive = bool(
            self._planner_enabled
            and self._planner_process is not None
            and self._planner_process.is_alive()
        )
        jev_alive = bool(self._jev_process is not None and self._jev_process.is_alive())
        planner_ok = (not self._planner_enabled) or (planner_alive and self._planner_ready)
        return {
            "ok": jev_alive and self._jev_ready and planner_ok,
            "phase": self.phase.value if self.phase is not None else "stopped",
            "planner": {
                "enabled": self._planner_enabled,
                "model": self._planner_model_id if self._planner_enabled else None,
                "alive": planner_alive,
                "ready": self._planner_ready if self._planner_enabled else False,
                "pid": self.pids["planner"],
                "busy": planner_busy,
                "request_id": planner_request_id,
                "last_cancelled": last_cancelled,
                "load": self._planner_load,
            },
            "jev": {
                "alive": jev_alive,
                "ready": self._jev_ready,
                "pid": self.pids["jev"],
                "busy": self._jev_busy,
                "request_id": jev_active_request_id,
                "lane": jev_active_lane,
                "queue_length": jev_queue_length,
                "waiting": bool(self._jev_waiting is not None and self._jev_waiting.is_set()),
                "idle": bool(self._jev_idle is None or self._jev_idle.is_set()),
                "models": dict(self._jev_model_ids),
                "encoders": dict(self._jev_encoders),
                "load": self._jev_load,
            },
            "dispatch_paused": bool(self.pause_j_ev is not None and self.pause_j_ev.is_set()),
        }

    def _handle_planner_http(
        self,
        handler: GatewayRequestHandler,
        payload: dict[str, Any],
        received_ns: int,
    ) -> dict[str, Any] | None:
        if self._shutdown_started:
            return {
                "ok": False,
                "status": "unavailable",
                "http_status": 503,
                "error": "gateway is shutting down",
            }
        if not self._planner_enabled:
            return {
                "ok": False,
                "status": "planner_disabled",
                "http_status": 503,
                "error": "planner worker is disabled",
            }
        request_id = (
            handler.headers.get("X-Request-ID")
            or payload.get("request_id")
            or uuid4().hex
        )
        request_id = str(request_id)
        job = PlannerJob(
            request_id=request_id,
            payload=payload,
            received_ns=received_ns,
        )
        with self._planner_state_lock:
            if request_id in self._planner_jobs:
                return {
                    "ok": False,
                    "status": "conflict",
                    "http_status": 409,
                    "error": f"duplicate planner request_id: {request_id}",
                }
            self._planner_jobs[request_id] = job

        thread = threading.Thread(
            target=self._run_planner_job,
            args=(job,),
            name=f"planner-{request_id[:12]}",
            daemon=True,
        )
        thread.start()

        def cancel_for_disconnect() -> None:
            job.local_cancel.set()
            with self._planner_state_lock:
                if self._planner_current_id == request_id:
                    self._signal_planner_cancel()

        disconnected = False

        def on_disconnect() -> None:
            nonlocal disconnected
            if not disconnected:
                disconnected = True
                cancel_for_disconnect()

        result = self._wait_for_http_future(
            job.future, handler.connection, on_disconnect
        )
        with self._planner_state_lock:
            self._planner_jobs.pop(request_id, None)
        if disconnected:
            return None
        result = dict(result)
        result["gateway_finished_ns"] = _now_ns()
        result.setdefault("timestamps", {})
        result["timestamps"].update(
            {
                "gateway_received_ns": received_ns,
                "gateway_queued_ns": received_ns,
                "gateway_worker_dispatch_ns": job.dispatch_ns,
            }
        )
        result.setdefault("metrics", {})
        result["metrics"]["gateway_queue_wait_ms"] = _elapsed_ms(
            received_ns, job.dispatch_ns
        )
        result["metrics"]["gateway_e2e_ms"] = _elapsed_ms(
            received_ns, result["gateway_finished_ns"]
        )
        result["request_id"] = request_id
        return result

    def _run_planner_job(self, job: PlannerJob) -> None:
        response: dict[str, Any] | None = None
        cancel_requested_ns = 0
        slot_released_ns = 0
        self._planner_lock.acquire()
        try:
            if job.local_cancel.is_set() or self._stop.is_set():
                finish_ns = _now_ns()
                response = {
                    "ok": True,
                    "status": "cancelled",
                    "http_status": 200,
                    "model": self._planner_model_id,
                    "worker": "planner",
                    "timestamps": {
                        "gateway_received_ns": job.received_ns,
                        "gateway_worker_dispatch_ns": None,
                        "inference_finished_ns": None,
                    },
                    "metrics": {
                        "model_infer_ms": None,
                        "gateway_queue_wait_ms": _elapsed_ms(
                            job.received_ns, finish_ns
                        ),
                    },
                    "output": {
                        "prompt_ids": [],
                        "output_ids": [],
                        "text": "",
                    },
                    "request_id": job.request_id,
                }
            else:
                with self._planner_state_lock:
                    self._planner_current_id = job.request_id
                    self._planner_busy = True
                    self._planner_cancel.clear()
                    self._planner_cancel_requested_ns.value = 0
                    job.dispatch_ns = _now_ns()
                self._planner_connection.send(
                    {
                        "op": "planner",
                        "request_id": job.request_id,
                        "payload": job.payload,
                    }
                )
                response = self._planner_connection.recv()
                response = dict(response)
                response.setdefault("timestamps", {})
                response["timestamps"]["gateway_worker_dispatch_ns"] = job.dispatch_ns
                response.setdefault("metrics", {})
                response["metrics"]["gateway_queue_wait_ms"] = _elapsed_ms(
                    job.received_ns, job.dispatch_ns
                )
                response["request_id"] = job.request_id
        except Exception as error:
            response = {
                "ok": False,
                "status": "error",
                "http_status": 500,
                "model": self._planner_model_id,
                "worker": "planner",
                "request_id": job.request_id,
                "error": f"{type(error).__name__}: {error}",
                "traceback": traceback.format_exc(),
                "timestamps": {
                    "gateway_received_ns": job.received_ns,
                    "gateway_worker_dispatch_ns": job.dispatch_ns,
                },
                "metrics": {
                    "model_infer_ms": None,
                    "gateway_queue_wait_ms": _elapsed_ms(
                        job.received_ns, _now_ns()
                    ),
                },
            }
        finally:
            with self._planner_state_lock:
                cancel_requested_ns = int(self._planner_cancel_requested_ns.value)
                was_current = self._planner_current_id == job.request_id
                if was_current:
                    self._planner_current_id = None
                    self._planner_busy = False
                    self._planner_cancel.clear()
                    self._planner_cancel_requested_ns.value = 0
                self._planner_lock.release()
                if was_current:
                    self.phase.value = "idle"
                slot_released_ns = _now_ns()

        assert response is not None
        response.setdefault("timestamps", {})["gateway_slot_released_ns"] = (
            slot_released_ns
        )
        response.setdefault("metrics", {})
        cancellation_observed_ns = response["timestamps"].get(
            "cancellation_observed_ns"
        )
        response["metrics"]["cancel_to_ready_ms"] = (
            _elapsed_ms(cancel_requested_ns, slot_released_ns)
            if cancel_requested_ns and cancellation_observed_ns is not None
            else None
        )
        if (
            response.get("status") == "cancelled"
            and response["metrics"]["cancel_to_ready_ms"] is not None
        ):
            with self._planner_state_lock:
                self._last_cancelled_planner = {
                    "request_id": response["request_id"],
                    "cancel_to_ready_ms": response["metrics"]["cancel_to_ready_ms"],
                    "cancellation_observed_ns": cancellation_observed_ns,
                    "slot_released_ns": slot_released_ns,
                }
        job.future.set_result(response)

    def _signal_planner_cancel(self) -> None:
        self._planner_cancel_requested_ns.value = _now_ns()
        self._planner_cancel.set()

    def cancel(self, request_id: str | None = None) -> dict[str, Any]:
        requested_ns = _now_ns()
        with self._planner_state_lock:
            target_id = request_id or self._planner_current_id
            if target_id is None:
                return {
                    "ok": False,
                    "status": "not_found",
                    "http_status": 404,
                    "error": "no planner request is active",
                    "timestamps": {"cancel_requested_ns": requested_ns},
                }
            target_id = str(target_id)
            job = self._planner_jobs.get(target_id)
            if job is None:
                return {
                    "ok": False,
                    "status": "not_found",
                    "http_status": 404,
                    "error": f"unknown planner request_id: {target_id}",
                    "request_id": target_id,
                    "timestamps": {"cancel_requested_ns": requested_ns},
                }
            job.local_cancel.set()
            active = self._planner_current_id == target_id
            if active:
                self._signal_planner_cancel()
        return {
            "ok": True,
            "status": "cancel_requested",
            "http_status": 202,
            "request_id": target_id,
            "active_in_model": active,
            "timestamps": {"cancel_requested_ns": requested_ns},
        }

    def _jev_worker_available(self) -> bool:
        return bool(self._jev_ready and self._jev_process is not None and self._jev_process.is_alive())

    def _parse_jev_headers(
        self,
        handler: GatewayRequestHandler,
        *,
        require_lane: bool,
    ) -> tuple[str, str, int] | dict[str, Any]:
        lane = handler.headers.get("X-Jev-Lane", "task").strip().lower()
        role = handler.headers.get("X-Jev-Role", "task").strip().lower()
        if require_lane and lane not in LANE_PRIORITY:
            return {
                "ok": False,
                "status": "invalid_request",
                "http_status": 400,
                "error": f"unsupported X-Jev-Lane: {lane}",
            }
        if role not in ROLE_INSTANCE:
            return {
                "ok": False,
                "status": "invalid_request",
                "http_status": 400,
                "error": f"unsupported X-Jev-Role: {role}",
            }
        timeout_header = handler.headers.get(
            "X-Request-Timeout-Ms", str(DEFAULT_REQUEST_TIMEOUT_MS)
        )
        try:
            timeout_ms = int(timeout_header)
        except ValueError:
            return {
                "ok": False,
                "status": "invalid_request",
                "http_status": 400,
                "error": "X-Request-Timeout-Ms must be an integer",
            }
        if timeout_ms < 0:
            return {
                "ok": False,
                "status": "invalid_request",
                "http_status": 400,
                "error": "X-Request-Timeout-Ms must be non-negative",
            }
        return lane, role, timeout_ms

    def _submit_jev_job(
        self,
        handler: GatewayRequestHandler,
        payload: dict[str, Any],
        received_ns: int,
        *,
        op: str,
        lane: str,
        role: str,
        timeout_ms: int,
        priority: int,
    ) -> dict[str, Any]:
        request_id = (
            handler.headers.get("X-Request-ID")
            or payload.get("request_id")
            or uuid4().hex
        )
        request_id = str(request_id)
        enqueued_ns = _now_ns()
        instance_name = ROLE_INSTANCE[role]
        model_id = self._jev_model_ids.get(instance_name, JEV_MODEL_ID)
        encoder_id = self._jev_encoders.get(instance_name)
        with self._jev_pending_lock:
            if not self._jev_worker_available():
                phase = self.phase.value
                return {
                    "ok": False,
                    "status": "jev_unavailable",
                    "http_status": 503,
                    "error": "Jev worker is unavailable",
                    "model": model_id,
                    "encoder": encoder_id,
                    "request_id": request_id,
                    "lane": lane,
                    "role": role,
                    "planner_phase": phase,
                    "planner_concurrent": phase in ("prefill", "decode"),
                    "metrics": {
                        "gateway_queue_wait_ms": None,
                        "model_infer_ms": None,
                        "gateway_e2e_ms": _elapsed_ms(received_ns, _now_ns()),
                    },
                }
            if request_id in self._jev_pending or request_id == self._jev_active_id:
                return {
                    "ok": False,
                    "status": "conflict",
                    "http_status": 409,
                    "error": f"duplicate Jev request_id: {request_id}",
                }
            job = JevJob(
                request_id=request_id,
                sequence=next(self._jev_sequence),
                payload=payload,
                lane=lane,
                role=role,
                timeout_ms=timeout_ms,
                received_ns=received_ns,
                enqueued_ns=enqueued_ns,
                deadline_ns=enqueued_ns + timeout_ms * 1_000_000,
                planner_phase_at_enqueue=self.phase.value,
                op=op,
            )
            self._jev_pending[request_id] = job
            self._jev_queue.put((priority, job.sequence, job))
            if op == "jev":
                self._jev_idle.clear()
                self._jev_waiting.set()

        def cancel_for_disconnect() -> None:
            job.cancelled.set()

        result = self._wait_for_http_future(
            job.future, handler.connection, cancel_for_disconnect
        )
        result = dict(result)
        result["request_id"] = request_id
        result.setdefault("model", model_id)
        result.setdefault("encoder", encoder_id)
        result.setdefault("timestamps", {})
        result["timestamps"].update(
            {
                "gateway_received_ns": received_ns,
                "gateway_enqueued_ns": enqueued_ns,
                "gateway_dequeued_ns": job.dequeued_ns,
                "gateway_worker_dispatch_ns": job.dispatch_ns,
                "planner_phase_observed_ns": job.dispatch_ns,
                "gateway_finished_ns": _now_ns(),
            }
        )
        result["planner_phase"] = job.planner_phase or job.planner_phase_at_enqueue
        result["planner_concurrent"] = result["planner_phase"] in ("prefill", "decode")
        result.setdefault("metrics", {})
        result["metrics"]["gateway_queue_wait_ms"] = _elapsed_ms(
            enqueued_ns, job.dispatch_ns
        )
        result["metrics"]["gateway_e2e_ms"] = _elapsed_ms(
            received_ns, result["timestamps"]["gateway_finished_ns"]
        )
        model_infer_ms = result["metrics"].get("model_infer_ms")
        if model_infer_ms is not None:
            result["metrics"]["worker_ipc_ms"] = max(
                0.0,
                result["metrics"]["gateway_e2e_ms"]
                - (result["metrics"]["gateway_queue_wait_ms"] or 0.0)
                - model_infer_ms,
            )
        else:
            result["metrics"]["worker_ipc_ms"] = None
        return result

    def _handle_jev_http(
        self,
        handler: GatewayRequestHandler,
        payload: dict[str, Any],
        received_ns: int,
    ) -> dict[str, Any] | None:
        if self._shutdown_started:
            return {
                "ok": False,
                "status": "unavailable",
                "http_status": 503,
                "error": "gateway is shutting down",
            }
        parsed = self._parse_jev_headers(handler, require_lane=True)
        if isinstance(parsed, dict):
            return parsed
        lane, role, timeout_ms = parsed
        return self._submit_jev_job(
            handler,
            payload,
            received_ns,
            op="jev",
            lane=lane,
            role=role,
            timeout_ms=timeout_ms,
            priority=LANE_PRIORITY[lane],
        )

    def _handle_jev_count_http(
        self,
        handler: GatewayRequestHandler,
        payload: dict[str, Any],
        received_ns: int,
    ) -> dict[str, Any] | None:
        if self._shutdown_started:
            return {
                "ok": False,
                "status": "unavailable",
                "http_status": 503,
                "error": "gateway is shutting down",
            }
        parsed = self._parse_jev_headers(handler, require_lane=False)
        if isinstance(parsed, dict):
            return parsed
        _, role, timeout_ms = parsed
        if "requests" in payload:
            requests_list = payload.get("requests")
            if (
                not isinstance(requests_list, list)
                or not requests_list
                or not all(isinstance(item, dict) for item in requests_list)
            ):
                return {
                    "ok": False,
                    "status": "invalid_request",
                    "http_status": 400,
                    "error": "requests must be a non-empty list of objects",
                }
        elif "state" not in payload or "questions" not in payload:
            return {
                "ok": False,
                "status": "invalid_request",
                "http_status": 400,
                "error": "token count payload requires state and questions, or requests",
            }
        return self._submit_jev_job(
            handler,
            payload,
            received_ns,
            op="jev_count",
            lane="survival",
            role=role,
            timeout_ms=timeout_ms,
            priority=-1,
        )

    def _jev_dispatcher(self) -> None:
        while not self._stop.is_set():
            if not self._jev_worker_available():
                self._fail_pending_jev("Jev worker is unavailable", status="jev_unavailable")
                self._set_jev_idle_if_empty()
                return
            if self.pause_j_ev.is_set():
                self._set_jev_idle_if_empty()
                self._stop.wait(0.01)
                continue
            try:
                _, _, job = self._jev_queue.get(timeout=0.1)
            except queue.Empty:
                self._set_jev_idle_if_empty()
                continue
            if self.pause_j_ev.is_set():
                priority = -1 if job.op == "jev_count" else LANE_PRIORITY[job.lane]
                self._jev_queue.put((priority, job.sequence, job))
                self._set_jev_idle_if_empty()
                continue
            job.dequeued_ns = _now_ns()
            with self._jev_pending_lock:
                self._jev_pending.pop(job.request_id, None)

            if job.cancelled.is_set():
                job.future.set_result(
                    self._jev_queue_failure(
                        job, 499, "cancelled_before_dispatch", "client_cancelled"
                    )
                )
                self._set_jev_idle_if_empty()
                continue
            if job.deadline_ns <= _now_ns():
                job.future.set_result(
                    self._jev_queue_failure(job, 504, "dropped_expired", "expired")
                )
                self._set_jev_idle_if_empty()
                continue
            if self._stop.is_set():
                job.future.set_result(
                    self._jev_queue_failure(job, 503, "gateway_stopped", "shutdown")
                )
                self._set_jev_idle_if_empty()
                continue
            if not self._jev_worker_available():
                job.future.set_result(
                    self._jev_queue_failure(job, 503, "jev_unavailable", "Jev worker is unavailable")
                )
                self._set_jev_idle_if_empty()
                continue

            if job.op == "jev":
                self._jev_waiting.set()
                self._jev_idle.clear()
            with self._jev_pending_lock:
                self._jev_active_id = job.request_id
                self._jev_active_lane = job.lane
                self._jev_active_op = job.op
                self._jev_busy = True
            job.dispatch_ns = _now_ns()
            job.planner_phase = self.phase.value
            try:
                self._jev_connection.send(
                    {
                        "op": job.op,
                        "request_id": job.request_id,
                        "role": job.role,
                        "payload": job.payload,
                    }
                )
                response = self._jev_connection.recv()
                response = dict(response)
            except (EOFError, OSError):
                self._jev_ready = False
                response = self._jev_queue_failure(job, 503, "jev_unavailable", "Jev worker connection closed")
            except Exception as error:
                instance_name = ROLE_INSTANCE[job.role]
                response = {
                    "ok": False,
                    "status": "error",
                    "http_status": 500,
                    "model": self._jev_model_ids.get(instance_name, JEV_MODEL_ID),
                    "encoder": self._jev_encoders.get(instance_name),
                    "worker": instance_name,
                    "role": job.role,
                    "lane": job.lane,
                    "request_id": job.request_id,
                    "error": f"{type(error).__name__}: {error}",
                    "traceback": traceback.format_exc(),
                    "timestamps": {
                        "gateway_worker_dispatch_ns": job.dispatch_ns,
                    },
                    "metrics": {"model_infer_ms": None},
                }
            finally:
                with self._jev_pending_lock:
                    self._jev_active_id = None
                    self._jev_active_lane = None
                    self._jev_active_op = None
                    self._jev_busy = False
                self._set_jev_idle_if_empty()
            if not job.future.done():
                job.future.set_result(response)
        self._fail_pending_jev("gateway stopped")
        self._jev_waiting.clear()
        self._jev_idle.set()

    def _jev_queue_failure(
        self, job: JevJob, http_status: int, status: str, reason: str
    ) -> dict[str, Any]:
        instance_name = ROLE_INSTANCE[job.role]
        return {
            "ok": False,
            "status": status,
            "http_status": http_status,
            "model": self._jev_model_ids.get(instance_name, JEV_MODEL_ID),
            "encoder": self._jev_encoders.get(instance_name),
            "worker": instance_name,
            "role": job.role,
            "lane": job.lane,
            "request_id": job.request_id,
            "error": reason,
            "timestamps": {
                "gateway_worker_dispatch_ns": None,
            },
            "metrics": {
                "model_infer_ms": None,
                "gateway_queue_wait_ms": _elapsed_ms(
                    job.enqueued_ns, job.dequeued_ns or _now_ns()
                ),
            },
            "choice": None,
            "probabilities": None,
            "answers": None,
            "output": None,
            "planner_phase": job.planner_phase or job.planner_phase_at_enqueue,
        }

    def _set_jev_idle_if_empty(self) -> None:
        with self._jev_pending_lock:
            pending_infer = any(job.op == "jev" for job in self._jev_pending.values())
            active_infer = (
                self._jev_active_id is not None and self._jev_active_op == "jev"
            )
        if not pending_infer and not active_infer:
            self._jev_waiting.clear()
            self._jev_idle.set()
        else:
            self._jev_idle.clear()
            self._jev_waiting.set()

    def _fail_pending_jev(self, reason: str, *, status: str = "gateway_stopped") -> None:
        while True:
            with self._jev_pending_lock:
                try:
                    _, _, job = self._jev_queue.get_nowait()
                except queue.Empty:
                    return
                self._jev_pending.pop(job.request_id, None)
            if not job.future.done():
                job.future.set_result(
                    self._jev_queue_failure(job, 503, status, reason)
                )

    @staticmethod
    def _wait_for_http_future(
        future: Future,
        connection: socket.socket,
        on_disconnect: Any,
    ) -> dict[str, Any]:
        while True:
            try:
                return future.result(timeout=0.01)
            except FutureTimeoutError:
                try:
                    readable, _, _ = select.select([connection], [], [], 0)
                    if readable:
                        peeked = connection.recv(1, socket.MSG_PEEK)
                        if peeked == b"":
                            on_disconnect()
                except (OSError, ValueError):
                    on_disconnect()

    def shutdown(self) -> dict[str, Any]:
        if self._shutdown_status is not None:
            return dict(self._shutdown_status)
        if self._shutdown_started:
            while self._shutdown_status is None:
                time.sleep(0.01)
            return dict(self._shutdown_status)
        self._shutdown_started = True
        self._stop.set()
        self.pause_j_ev.clear()

        if self._server is not None:
            try:
                self._server.shutdown()
            except Exception:
                pass
            try:
                self._server.server_close()
            except Exception:
                pass
            self._server = None
        if (
            self._server_thread is not None
            and self._server_thread.is_alive()
            and self._server_thread is not threading.current_thread()
        ):
            self._server_thread.join(timeout=2)

        if self._dispatcher is not None and self._dispatcher.is_alive():
            self._dispatcher.join(timeout=1)

        self._planner_ready = False
        self._jev_ready = False
        for connection in (self._planner_connection, self._jev_connection):
            if connection is None:
                continue
            try:
                connection.send({"op": "shutdown"})
            except (BrokenPipeError, EOFError, OSError):
                pass

        processes = [
            process
            for process in (self._planner_process, self._jev_process)
            if process is not None
        ]
        # Cooperative exit first: each worker owns its share of the cross-process
        # semaphores and releases them on the shutdown message. Terminating
        # immediately left resource_tracker reporting two leaked semaphore objects.
        grace_deadline = time.monotonic() + 2.0
        for process in processes:
            remaining = grace_deadline - time.monotonic()
            if remaining > 0 and process.is_alive():
                process.join(timeout=remaining)
        for process in processes:
            if process.is_alive():
                process.terminate()
        for process in processes:
            process.join(timeout=5)
        for process in processes:
            if process.is_alive():
                process.kill()
                process.join(timeout=5)

        exit_codes = {
            "planner": self._planner_process.exitcode
            if self._planner_process is not None
            else None,
            "jev": self._jev_process.exitcode if self._jev_process is not None else None,
        }
        alive = {
            name: bool(
                process is not None and process.is_alive()
            )
            for name, process in (
                ("planner", self._planner_process),
                ("jev", self._jev_process),
            )
        }
        pids = dict(self.pids)

        for connection in (self._planner_connection, self._jev_connection):
            if connection is not None:
                try:
                    connection.close()
                except Exception:
                    pass
        for process in processes:
            try:
                process.close()
            except (ValueError, AttributeError):
                pass
        self._planner_connection = None
        self._jev_connection = None
        self._planner_process = None
        self._jev_process = None
        # Drop strong references so every shared primitive's finalizer runs while
        # multiprocessing's resource tracker is still alive.
        self._planner_cancel = None
        self._planner_cancel_requested_ns = None
        self._jev_waiting = None
        self._jev_idle = None
        self.pause_j_ev = None
        self.phase = None
        status = {
            "ok": not any(alive.values()),
            "status": "stopped" if not any(alive.values()) else "stop_failed",
            "pids": pids,
            "exit_codes": exit_codes,
            "alive": alive,
        }
        self._shutdown_status = status
        return dict(status)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Run the local model concurrency gateway"
    )
    parser.add_argument("--root", default=str(Path.home() / "mc-models"))
    parser.add_argument("--no-planner", action="store_true")
    parser.add_argument("--jev-model-dir", default=None)
    parser.add_argument("--planner-model-dir", default=None)
    parser.add_argument("--jev-model-id", default=None)
    parser.add_argument("--planner-model-id", default=None)
    args = parser.parse_args()
    enable_planner = False if args.no_planner else None
    with Gateway(
        args.root,
        enable_planner=enable_planner,
        planner_model_dir=args.planner_model_dir,
        jev_model_dir=args.jev_model_dir,
        planner_model_id=args.planner_model_id,
        jev_model_id=args.jev_model_id,
    ) as gateway:
        health = gateway.health()
        print(
            json.dumps(
                {
                    "url": gateway.url,
                    "pids": gateway.pids,
                    "planner_enabled": health["planner"]["enabled"],
                    "planner_model": health["planner"]["model"],
                    "jev_models": health["jev"]["models"],
                    "jev_encoders": health["jev"]["encoders"],
                    "planner": health["planner"]["load"],
                    "jev": health["jev"]["load"],
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            return 0


if __name__ == "__main__":
    raise SystemExit(main())
