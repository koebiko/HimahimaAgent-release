"""Start the standard experiment runner and private model relay under one GPU lease."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import time

from model_concurrency_gateway import Gateway, _env_flag

_RUNTIME_PACKAGES = ('transformers==5.23.0', 'jinja2>=3.1.6')
_NO_DEPS_PACKAGES = ('tinyjev==0.1.3', 'laya==0.4.35', 'decider-ai==1.10.0',
                     'einops==0.8.2', 'fla-core==0.6.0', 'flash-linear-attention==0.6.0')
# `gpu lab` races the previous unit's teardown: "Unit mc-gpu-job.service was
# already loaded or has a fragment file" is transient, so back off for ~60 s
# instead of failing the run after three 4 s retries.
_GPU_LEASE_RETRY_DELAYS = (2, 4, 8, 12, 16, 18)
_LEASE_BUSY_MARKER = 'Unit mc-gpu-job.service was already loaded'


def run_leased_command(command, *, delays=_GPU_LEASE_RETRY_DELAYS, sleep=time.sleep,
                       popen=subprocess.Popen, output=None):
    """Run `gpu lab` with exponential retries only for a transient unit conflict."""
    stream = sys.stdout if output is None else output
    max_attempts = len(delays) + 1
    for attempt in range(max_attempts):
        registration_busy = False
        with popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                   text=True, bufsize=1) as child:
            for line in child.stdout:
                stream.write(line)
                stream.flush()
                registration_busy |= _LEASE_BUSY_MARKER in line
            result = child.wait()
        if not result or not registration_busy or attempt >= len(delays):
            return result
        delay = delays[attempt]
        stream.write(json.dumps({
            'event': 'gpu_lease_retry',
            'attempt': attempt + 1,
            'max_attempts': max_attempts,
            'delay_s': delay,
            'reason': 'unit_already_loaded',
        }, ensure_ascii=False) + '\n')
        stream.flush()
        sleep(delay)
    return 1


def leased_env_prefix(environ=None):
    """Carry MC_* settings across the gpu lab boundary.

    gpu lab starts a systemd unit with a fixed --setenv list, so variables such as
    MC_JEV_MODEL_DIR would otherwise vanish before the leased gateway starts.
    """
    source = os.environ if environ is None else environ
    return ['env', *[f'{key}={value}' for key, value in sorted(source.items()) if key.startswith('MC_')]]


def tokenizer_environment(state):
    cache_root = os.environ.get('MC_PYTHON_ENV_CACHE_DIR')
    if cache_root:
        key_payload = json.dumps([
            sys.executable,
            list(sys.version_info[:2]),
            list(_RUNTIME_PACKAGES),
            list(_NO_DEPS_PACKAGES),
        ])
        key = hashlib.sha256(key_payload.encode('utf-8')).hexdigest()[:12]
        environment = Path(cache_root) / f'py{sys.version_info.major}.{sys.version_info.minor}-{key}'
    else:
        environment = state / 'python-env'
    python = environment / 'bin/python'
    ready = environment / '.ready'
    if not (python.exists() and ready.exists()):
        shutil.rmtree(environment, ignore_errors=True)
        subprocess.run([sys.executable, '-m', 'venv', '--system-site-packages', str(environment)], check=True)
        site = environment / 'lib' / f'python{sys.version_info.major}.{sys.version_info.minor}' / 'site-packages'
        (site / 'remote-base.pth').write_text(sysconfig.get_path('purelib') + '\n')
        subprocess.run([str(python), '-m', 'pip', 'install', *_RUNTIME_PACKAGES], check=True)
        subprocess.run([str(python), '-m', 'pip', 'install', '--no-deps', *_NO_DEPS_PACKAGES], check=True)
        ready.write_text('ok\n')
    return python


def main():
    state, *args = sys.argv[1:]
    directory = Path(state).parent
    if args[0] == '--leased':
        leased_args = args[1:]
        bundler_cache = None
        if len(leased_args) >= 2 and leased_args[0] == '--bundler-cache':
            bundler_cache = leased_args[1]
            leased_args = leased_args[2:]
        model_root = Path(os.environ.get('MC_MODEL_ROOT') or (Path.home() / 'mc-models')).expanduser()
        enable_planner = not _env_flag('MC_GATEWAY_DISABLE_PLANNER', False)
        with Gateway(model_root, enable_planner=enable_planner) as gateway:
            health = gateway.health()
            planner_info = health.get('planner') or {}
            jev_info = health.get('jev') or {}
            planner_enabled = bool(planner_info.get('enabled', enable_planner))
            planner_model = planner_info.get('model') if planner_enabled else 'planner-disabled'
            planner_dir = (
                (planner_info.get('load') or {}).get('directory')
                or os.environ.get('MC_PLANNER_MODEL_DIR')
                or str(gateway.model_root / 'Qwen3.5-4B')
            )
            env = {
                **os.environ,
                'DEEPSEEK_BASE_URL': gateway.url + '/api/v1',
                'DEEPSEEK_MODEL': planner_model or 'Qwen3.5-4B',
                'MC_TINYJEV_ENDPOINT': gateway.url + '/api/alpha/decisions',
                'MC_TINYJEV_TOKEN_COUNT_ENDPOINT': gateway.url + '/api/alpha/tokens',
                'MC_GATEWAY_HEALTH_ENDPOINT': gateway.url + '/health',
                'MC_GATEWAY_PLANNER_ENABLED': '1' if planner_enabled else '0',
                'TASK_ENGINE_TOKENIZER_PYTHON': sys.executable,
                'TASK_ENGINE_TOKENIZER_ENABLE_THINKING': '0',
            }
            if bundler_cache:
                env['MC_BUNDLER_CACHE_DIR'] = bundler_cache
            if planner_enabled and planner_dir and Path(planner_dir).is_dir():
                env['TASK_ENGINE_TOKENIZER_DIRECTORY'] = planner_dir
            else:
                env.pop('TASK_ENGINE_TOKENIZER_DIRECTORY', None)
            print(json.dumps({
                'event': 'gateway_ready',
                'url': gateway.url,
                'planner_enabled': planner_enabled,
                'planner_model': planner_model,
                'jev_models': jev_info.get('models'),
                'jev_encoders': jev_info.get('encoders'),
            }, ensure_ascii=False), flush=True)
            return subprocess.run(['node', *leased_args], cwd=Path(__file__).resolve().parents[1],
                                  env=env, check=False).returncode
    python = tokenizer_environment(directory)
    bundler_cache = os.environ.get('MC_BUNDLER_CACHE_DIR')
    extra = ['--bundler-cache', bundler_cache] if bundler_cache else []
    command = ['gpu', 'lab', '--', *leased_env_prefix(), str(python), '-u', __file__, state, '--leased', *extra, *args]
    return run_leased_command(command)


if __name__ == '__main__':
    sys.exit(main())
