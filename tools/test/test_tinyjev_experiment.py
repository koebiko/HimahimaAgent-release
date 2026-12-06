import importlib.util
import io
import json
from pathlib import Path
import sys
from unittest import TestCase

_MODULE_PATH = Path(__file__).resolve().parents[1] / "tinyjev-experiment.py"
sys.path.insert(0, str(_MODULE_PATH.parent))
_SPEC = importlib.util.spec_from_file_location("tinyjev_experiment", _MODULE_PATH)
_MODULE = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_MODULE)


class LeasedEnvironmentTest(TestCase):
    def test_mc_settings_cross_the_gpu_lab_boundary(self):
        prefix = _MODULE.leased_env_prefix({
            "MC_JEV_MODEL_DIR": "decider-4b",
            "MC_PYTHON_ENV_CACHE_DIR": "/srv/cache",
            "PATH": "/usr/bin",
            "HOME": "/root",
        })
        self.assertEqual(prefix[0], "env")
        self.assertIn("MC_JEV_MODEL_DIR=decider-4b", prefix)
        self.assertIn("MC_PYTHON_ENV_CACHE_DIR=/srv/cache", prefix)
        self.assertFalse(any(entry.startswith("PATH=") for entry in prefix))
        self.assertFalse(any(entry.startswith("HOME=") for entry in prefix))

    def test_leased_command_runs_the_tokenizer_python(self):
        # The lease command must keep env before the interpreter so the inner process reads it.
        self.assertEqual(_MODULE.leased_env_prefix({"MC_JEV_MODEL_DIR": "decider-4b"})[:2],
                         ["env", "MC_JEV_MODEL_DIR=decider-4b"])
        self.assertEqual(_MODULE.leased_env_prefix({}), ["env"])


class _FakeChild:
    def __init__(self, lines, code):
        self.stdout = iter([lines]) if isinstance(lines, str) else iter(lines)
        self._code = code

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def wait(self):
        return self._code


def _lease_runner(results, delays=(0,) * 6):
    """results: list of (lines, exit_code); returns (popen, sleeps, output)."""
    sleeps = []
    output = io.StringIO()
    queue = list(results)

    def popen(command, **kwargs):
        assert command[0] == "gpu"
        lines, code = queue.pop(0)
        return _FakeChild(lines, code)

    code = _MODULE.run_leased_command(["gpu", "lab", "--", "python"], delays=delays,
                                      sleep=sleeps.append, popen=popen, output=output)
    return code, sleeps, output.getvalue()


class GpuLeaseRetryTest(TestCase):
    BUSY = "Unit mc-gpu-job.service was already loaded or has a fragment file\n"

    def test_transient_unit_conflict_retries_with_backoff_events(self):
        code, sleeps, output = _lease_runner(
            [(self.BUSY, 1)] * 4 + [("", 0)], delays=(2, 4, 8, 12, 16, 0))
        self.assertEqual(code, 0)
        self.assertEqual(sleeps, [2, 4, 8, 12])
        events = [json.loads(line) for line in output.splitlines() if line.startswith("{")]
        self.assertEqual([event["attempt"] for event in events], [1, 2, 3, 4])
        self.assertTrue(all(event["event"] == "gpu_lease_retry" for event in events))
        self.assertTrue(all(event["max_attempts"] == 7 for event in events))
        self.assertTrue(all(event["reason"] == "unit_already_loaded" for event in events))
        self.assertEqual([event["delay_s"] for event in events], [2, 4, 8, 12])

    def test_exhausted_backoff_returns_the_last_failure(self):
        code, sleeps, output = _lease_runner([(self.BUSY, 3)] * 7)
        self.assertEqual(code, 3)
        self.assertEqual(sleeps, [0] * 6)
        self.assertEqual(output.count('"event": "gpu_lease_retry"'), 6)

    def test_a_non_conflict_error_returns_immediately(self):
        code, sleeps, output = _lease_runner([("gpu lab: driver error\n", 5), ("", 0)])
        self.assertEqual(code, 5)
        self.assertEqual(sleeps, [])
        self.assertNotIn("gpu_lease_retry", output)