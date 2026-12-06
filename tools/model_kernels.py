"""Install and verify the native ROCm kernels used by the latency benchmark."""
import argparse
import hashlib
import importlib
import importlib.metadata
import inspect
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import tarfile
import urllib.request


def run(command, *, env=None, timeout=900):
    process = subprocess.Popen(command, env=env, start_new_session=True)
    try:
        code = process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
        raise
    if code:
        raise subprocess.CalledProcessError(code, command)


def install(output):
    import torch
    if torch.version.hip is None:
        raise RuntimeError('This installation recipe requires the existing ROCm PyTorch build')
    start = time.perf_counter()
    # The runtime/LLVM are already present; add only matching development headers/tools.
    if not all(Path(p).exists() for p in ['/opt/rocm/bin/hipcc', '/opt/rocm/include/hip/hip_runtime.h',
                                          '/opt/rocm/include/hipcub/hipcub.hpp']):
        run(['apt-get', 'install', '-y', '--no-upgrade', '--no-install-recommends',
             'hipcc', 'hip-dev', 'hipcub-dev', 'rocprim-dev'], timeout=600)
    run([sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check',
         'ninja==1.13.2', 'wheel', 'setuptools', 'einops==0.8.2'])
    run([sys.executable, '-m', 'pip', 'install', '--no-deps',
         'fla-core==0.6.0', 'flash-linear-attention==0.6.0'])
    env = {**os.environ, 'ROCM_PATH': '/opt/rocm', 'ROCM_HOME': '/opt/rocm',
           'HIP_ARCHITECTURES': 'gfx1100', 'PYTORCH_ROCM_ARCH': 'gfx1100', 'MAX_JOBS': '4',
           'CAUSAL_CONV1D_FORCE_BUILD': 'TRUE', 'PATH': str(Path(sys.executable).parent) + ':/opt/rocm/bin:' + os.environ['PATH']}
    # The release's hardcoded C++17 flags predate Torch 2.14's C++20 requirement.
    # Change build flags only; preserve the upstream kernel sources byte-for-byte.
    with urllib.request.urlopen('https://pypi.org/pypi/causal-conv1d/1.7.0/json', timeout=60) as response:
        release = json.load(response)
    source = next(item for item in release['urls'] if item['packagetype'] == 'sdist')
    with urllib.request.urlopen(source['url'], timeout=60) as response:
        archive = response.read()
    if hashlib.sha256(archive).hexdigest() != source['digests']['sha256']:
        raise RuntimeError('causal-conv1d source archive checksum mismatch')
    directory = Path(output).parent / 'kernel-source'
    directory.mkdir(exist_ok=True)
    archive_file = directory / source['filename']
    archive_file.write_bytes(archive)
    with tarfile.open(archive_file) as bundle:
        bundle.extractall(directory, filter='data')
    build_root = directory / 'causal_conv1d-1.7.0'
    setup = build_root / 'setup.py'
    original_setup = setup.read_text()
    setup.write_text(patch_build_standard(original_setup))
    env['CAUSAL_CONV1D_LOCAL_VERSION'] = 'torch214.cxx20'
    run([sys.executable, '-m', 'pip', 'install', '-v', '--no-deps', '--no-build-isolation',
         str(build_root)], env=env)
    record = {'elapsed_seconds': time.perf_counter() - start, 'torch': torch.__version__,
              'hip': torch.version.hip, 'target': 'gfx1100',
              'packages': {p: importlib.metadata.version(p) for p in
                           ['causal-conv1d', 'flash-linear-attention', 'fla-core', 'einops', 'triton-rocm']}}
    record['source'] = {'url': source['url'], 'sha256': source['digests']['sha256'],
                        'build_patch': '-std=c++17 -> -std=c++20',
                        'original_setup_sha256': hashlib.sha256(original_setup.encode()).hexdigest(),
                        'patched_setup_sha256': hashlib.sha256(setup.read_bytes()).hexdigest()}
    Path(output).write_text(json.dumps(record, indent=2))


def patch_build_standard(source):
    if source.count('-std=c++17') < 2:
        raise ValueError('Expected C++17 flags for both host and HIP compilation')
    return source.replace('-std=c++17', '-std=c++20')


def dispatch_report(entry):
    name = 'qwen3_5' if entry['id'].startswith('Qwen3.5') else 'lfm2'
    module = importlib.import_module(f'transformers.models.{name}.modeling_{name}')
    required = {'causal_conv1d_fn': 'causal_conv1d', 'causal_conv1d_update': 'causal_conv1d'}
    if name == 'qwen3_5':
        required.update(torch_chunk_gated_delta_rule='fla', torch_recurrent_gated_delta_rule='fla')
    found = {}
    for symbol, package in required.items():
        func = getattr(module, symbol)
        values = inspect.getclosurevars(func).nonlocals
        actual = values.get('implementation')
        if actual is None or not actual.__module__.startswith(package + '.') or not values.get('is_new_implementation'):
            raise RuntimeError(f'{name}.{symbol} is not dispatching to {package}: {values.get("is_new_implementation")}')
        found[symbol] = actual.__module__ + '.' + actual.__name__
    return {'module': module.__name__, 'dispatch': found}


def verify(entry):
    """Check numerical behavior on GPU before measuring, without timing instrumentation."""
    import torch
    import torch.nn.functional as F
    from causal_conv1d import causal_conv1d_fn, causal_conv1d_update
    if entry['id'].startswith('Qwen3.5'):
        # Surface FLA import failures instead of the optional-package dispatch swallowing them.
        import fla.ops.gated_delta_rule
    record = dispatch_report(entry)
    generator = torch.Generator(device='cuda').manual_seed(123)
    def rand(*shape):
        return torch.randn(shape, generator=generator, device='cuda', dtype=torch.bfloat16)
    x, weight = rand(1, 128, 64), rand(128, 4)
    with torch.inference_mode():
        fast = causal_conv1d_fn(x, weight, activation='silu')
        ref = F.silu(F.conv1d(x.float(), weight.float()[:, None], padding=3, groups=128)[..., :64]).to(x.dtype)
        torch.testing.assert_close(fast, ref, atol=0.04, rtol=0.02)
        state, token = rand(1, 128, 4), rand(1, 128)
        expected_state = torch.cat([state[..., 1:], token[..., None]], dim=-1)
        expected = F.silu((expected_state.float() * weight.float()).sum(-1)).to(x.dtype)
        updated = causal_conv1d_update(token, state, weight, activation='silu')
        torch.testing.assert_close(updated, expected, atol=0.04, rtol=0.02)
        torch.testing.assert_close(state, expected_state)
        record['conv_max_abs_error'] = float((fast.float() - ref.float()).abs().max())
        record['conv_update_max_abs_error'] = float((updated.float() - expected.float()).abs().max())
        if entry['id'].startswith('Qwen3.5'):
            from fla.ops.gated_delta_rule import chunk_gated_delta_rule, fused_recurrent_gated_delta_rule
            module = importlib.import_module(record['module'])
            q, k, v = rand(1, 64, 2, 128), rand(1, 64, 2, 128), rand(1, 64, 2, 128)
            g = -torch.rand((1, 64, 2), generator=generator, device='cuda') * 0.1
            beta = torch.sigmoid(torch.randn((1, 64, 2), generator=generator, device='cuda'))
            options = dict(q=q, k=k, v=v, g=g, beta=beta, output_final_state=True, use_qk_l2norm_in_kernel=True)
            out, state = chunk_gated_delta_rule(**options)
            reference = {('query' if key == 'q' else 'key' if key == 'k' else 'value' if key == 'v' else key): value
                         for key, value in options.items()}
            ref_out, ref_state = module.torch_chunk_gated_delta_rule.__wrapped__(**reference)
            torch.testing.assert_close(out, ref_out, atol=0.04, rtol=0.03)
            torch.testing.assert_close(state, ref_state, atol=0.04, rtol=0.03)
            options = {k: value[:, -1:].contiguous() for k, value in options.items() if isinstance(value, torch.Tensor)}
            options.update(initial_state=state.clone(), output_final_state=True, use_qk_l2norm_in_kernel=True)
            dec, _ = fused_recurrent_gated_delta_rule(**options)
            reference = {('query' if key == 'q' else 'key' if key == 'k' else 'value' if key == 'v' else key): value
                         for key, value in options.items()}
            reference['initial_state'] = state.clone()
            ref_dec, _ = module.torch_recurrent_gated_delta_rule.__wrapped__(**reference)
            torch.testing.assert_close(dec, ref_dec, atol=0.04, rtol=0.03)
            record.update(gdn_prefill_max_abs_error=float((out.float() - ref_out.float()).abs().max()),
                          gdn_decode_max_abs_error=float((dec.float() - ref_dec.float()).abs().max()))
    torch.cuda.synchronize()
    record['verified_on_gpu'] = True
    return record


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--install', action='store_true', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    install(args.output)
