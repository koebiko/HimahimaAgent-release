"""Prepare isolated dependencies, then run the benchmark under the remote GPU lease."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import time

_RUNTIME_PACKAGES = ('transformers==5.23.0', 'jinja2>=3.1.6')
_NO_DEPS_PACKAGES = ('tinyjev==0.1.3', 'laya==0.4.35')


def _python_env_dir(state_parent, *, accel=False):
    cache_root = os.environ.get('MC_PYTHON_ENV_CACHE_DIR')
    if not cache_root:
        return state_parent / 'python-env'
    key_payload = json.dumps([
        sys.executable,
        list(sys.version_info[:2]),
        list(_RUNTIME_PACKAGES),
        list(_NO_DEPS_PACKAGES),
        bool(accel),
    ])
    key = hashlib.sha256(key_payload.encode('utf-8')).hexdigest()[:12]
    suffix = '-accel' if accel else ''
    return Path(cache_root) / f'py{sys.version_info.major}.{sys.version_info.minor}-{key}{suffix}'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--spec', required=True)
    parser.add_argument('--state', required=True)
    parser.add_argument('--commit', required=True)
    args = parser.parse_args()
    state = Path(args.state)
    spec = json.loads(Path(args.spec).read_text())
    # Persist setup status even if pip or lease acquisition fails.
    state.write_text(json.dumps({'name': spec['name'], 'commit': args.commit,
                                 'status': 'preparing', 'jobs': []}))
    accel = bool(spec.get('acceleratedKernels'))
    env_dir = _python_env_dir(state.parent, accel=accel)
    python = env_dir / 'bin/python'
    ready = env_dir / '.ready'
    if not (python.exists() and ready.exists()):
        shutil.rmtree(env_dir, ignore_errors=True)
        subprocess.run([sys.executable, '-m', 'venv', '--system-site-packages', str(env_dir)], check=True)
        site = env_dir / 'lib' / ('python%d.%d' % sys.version_info[:2]) / 'site-packages'
        # Reuse the existing ROCm torch build, without modifying the shared venv.
        (site / 'remote-base.pth').write_text(sysconfig.get_path('purelib') + '\n')
        subprocess.run([str(python), '-m', 'pip', 'install', '--disable-pip-version-check',
                        *_RUNTIME_PACKAGES], check=True)
        subprocess.run([str(python), '-m', 'pip', 'install', '--no-deps', *_NO_DEPS_PACKAGES], check=True)
        if accel:
            subprocess.run([str(python), '-u', str(Path(__file__).with_name('model_kernels.py')),
                            '--install', '--output', str(env_dir / 'kernel-install.json')], check=True)
        ready.write_text('ok\n')
    if accel and (env_dir / 'kernel-install.json').exists() and not (state.parent / 'kernel-install.json').exists():
        shutil.copy2(env_dir / 'kernel-install.json', state.parent / 'kernel-install.json')
    script = Path(__file__).with_name('model-latency.py')
    command = ['gpu', 'lab', '--', 'timeout', '--signal=INT', '--kill-after=30',
               str(spec['timeoutSeconds']), str(python), '-u', str(script),
               '--spec', args.spec, '--state', args.state, '--commit', args.commit]
    # systemd may briefly retain the previous --collect transient unit after it exits.
    # Retry only this registration error, before the benchmark creates any jobs.
    for attempt in range(3):
        tail = ''
        with (state.parent / 'gpu-job.log').open('a') as log:
            process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                       text=True, bufsize=1)
            for line in process.stdout:
                print(line, end='', flush=True)
                log.write(line)
                log.flush()
                tail = (tail + line)[-16384:]
            result_code = process.wait()
        if not (result_code and 'Unit mc-gpu-job.service was already loaded' in tail
                and not json.loads(state.read_text()).get('jobs') and attempt < 2):
            break
        print('Transient GPU unit is still unloading; retrying lease registration.', flush=True)
        time.sleep(3)
    if result_code:
        data = json.loads(state.read_text())
        data.update(status='failed', error=f'GPU benchmark exited {result_code}')
        state.write_text(json.dumps(data))
    return result_code


if __name__ == '__main__':
    sys.exit(main())
