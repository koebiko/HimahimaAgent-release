"""Single-GPU batch-one latency benchmark. All model weights are loaded locally."""
import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import subprocess
import time
import traceback

os.environ['USE_TF'] = '0'
os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'


QUESTION = {
    'next_action': {'type': 'choice', 'instructions': 'Which next action should the Minecraft agent take based on the available state?',
                    'criteria': {'gather': 'Gather wood, stone or iron resources',
                                 'craft': 'Craft or smelt equipment with available resources',
                                 'explore': 'Explore to find missing resources'}}
}


def encode_causal(tokenizer, state):
    messages = [{'role': 'user', 'content': 'Minecraft state excerpt:\n' + state +
                 '\nQuestion and options:\n' + json.dumps(QUESTION) +
                 '\nExplain the next action using the available facts.'}]
    ids = tokenizer.apply_chat_template(messages, tokenize=True, return_dict=False,
                                       add_generation_prompt=True, enable_thinking=False)
    if not isinstance(ids, list) or not ids or not isinstance(ids[0], int):
        raise ValueError('chat template must return a flat list of token IDs')
    return ids, messages


def fit_excerpt(text, count, target):
    """Keep a real data prefix; accept a small difference from the requested length."""
    lo, hi = 0, len(text)
    best = ('', count(''))
    while lo <= hi:
        mid = (lo + hi) // 2
        candidate = text[:mid]
        n = count(candidate)
        if abs(n - target) < abs(best[1] - target):
            best = candidate, n
        if abs(n - target) <= 4:
            return candidate, n
        if n < target:
            lo = mid + 1
        else:
            hi = mid - 1
    if abs(best[1] - target) > 16:
        raise ValueError(f'Cannot fit real data near {target} tokens: {best[1]}')
    return best


def atomic_json(file, value):
    temporary = file.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str))
    temporary.replace(file)


def replay_input(spec, entry, target, repo):
    artifact = json.loads((repo / spec['inputArtifacts']).read_text(encoding='utf-8-sig'))
    payload = artifact['inputs'][f"{entry['id']}-{target}-input.json"]
    matches = [r for r in artifact['report']['results'] if r['model'] == entry['id'] and r['target_input_tokens'] == target]
    if not matches or any(r['input_tokens'] != len(payload['input_ids']) for r in matches):
        raise ValueError('saved input length disagrees with baseline measurement')
    return payload


def run_model(entry, spec, text, output_dir, update):
    import torch
    from transformers import AutoModelForCausalLM, AutoModelForImageTextToText, AutoTokenizer, StoppingCriteria, StoppingCriteriaList
    directory = Path(spec['modelRoot']).expanduser() / entry['directory']
    start = time.perf_counter()
    kernel_report = None
    if spec.get('acceleratedKernels'):
        from model_kernels import verify
        kernel_report = verify(entry)
        start = time.perf_counter()
    if entry['type'] == 'causal':
        tok = AutoTokenizer.from_pretrained(directory, local_files_only=True)
        config = json.loads((directory / 'config.json').read_text())
        loader = AutoModelForImageTextToText if config.get('model_type') == 'qwen3_5' else AutoModelForCausalLM
        model = loader.from_pretrained(directory, local_files_only=True,
                    dtype=torch.bfloat16, device_map='cuda:0', attn_implementation='sdpa').eval()
        def encode(state):
            return encode_causal(tok, state)
        def count(state):
            return len(encode(state)[0])
    elif entry['type'] == 'tinyjev':
        import tinyjev
        from tinyjev.agent import normalize_request
        agent = tinyjev.load(str(directory), backend='torch', device='cuda')
        model = agent.backbone.model
        def encoded(state):
            return agent.family.encode(normalize_request({'state': state, 'questions': QUESTION})[0])
        def count(state):
            e = encoded(state)
            assert len(e.rows) == 1
            return len(e.prefix) + len(e.rows[0])
    else:
        import laya
        agent = laya.load(str(directory), device='cuda', compile=False, fast=False)
        model = agent.model
        internal = {k: agent._to_internal(v) for k, v in QUESTION.items()}
        def encoded(state):
            return agent._encode_state(state, list(QUESTION), internal, max_len=1024)
        def count(state):
            return len(agent._encode_state(state, list(QUESTION), internal, max_len=4096)[0]['ids'])
    torch.cuda.synchronize()
    load_ms = (time.perf_counter() - start) * 1000
    parameter_dtypes = sorted({str(p.dtype) for p in model.parameters()})
    for target in spec['inputTokens']:
        prior = replay_input(spec, entry, target, Path(__file__).resolve().parent.parent) if spec.get('inputArtifacts') else None
        if prior:
            state, actual = prior['state'], len(prior['input_ids'])
            if encode(state)[0] != prior['input_ids']:
                raise ValueError('replayed token IDs differ from the saved baseline')
        else:
            state, actual = fit_excerpt(text, count, target - 4 if entry['type'] == 'laya' and target == 1024 else target)
        payload = {'state': state, 'questions': QUESTION}
        details = {'model': entry['id'], 'type': entry['type'], 'target_input_tokens': target,
                   'input_tokens': actual, 'load_ms': load_ms, 'parameter_dtypes': parameter_dtypes,
                   'directory': str(directory), 'batch_size': 1, 'warmups': 1, 'repeats': 1}
        if kernel_report:
            details['kernels'] = kernel_report
        if prior:
            details['input_ids_sha256'] = hashlib.sha256(json.dumps(prior['input_ids']).encode()).hexdigest()
        if entry['type'] == 'causal':
            ids, messages = encode(state)
            payload['messages'] = messages
            payload['input_ids'] = ids
        elif entry['type'] == 'tinyjev':
            e = encoded(state)
            details.update(state_prefix_tokens=len(e.prefix), question_branch_tokens=len(e.rows[0]))
            payload['input_ids'] = e.prefix + e.rows[0]
        else:
            e = encoded(state)[0]
            details['state_stats'] = e['state_stats']
            payload['input_ids'] = e['ids']
        input_file = output_dir / f"{entry['id']}-{target}-input.json"
        atomic_json(input_file, payload)
        for output_tokens in spec['outputTokens'] if entry['type'] == 'causal' else [None]:
            result = {**details, 'requested_output_tokens': output_tokens, 'input_file': str(input_file)}
            update(result, 'running')
            if output_tokens:
                class FirstToken(StoppingCriteria):
                    def __init__(self):
                        self.first = None
                    def __call__(self, input_ids, scores, **kwargs):
                        if self.first is None:
                            torch.cuda.synchronize()
                            self.first = time.perf_counter()
                        return False
                def generate():
                    torch.cuda.synchronize()
                    started = time.perf_counter()
                    current_ids, _ = encode(state)
                    inputs = {'input_ids': torch.tensor([current_ids], device='cuda')}
                    inputs['attention_mask'] = torch.ones_like(inputs['input_ids'])
                    timer = FirstToken()
                    with torch.inference_mode():
                        out = model.generate(**inputs, do_sample=False, use_cache=True,
                            min_new_tokens=output_tokens, max_new_tokens=output_tokens,
                            pad_token_id=tok.pad_token_id or tok.eos_token_id,
                            stopping_criteria=StoppingCriteriaList([timer]))
                    torch.cuda.synchronize()
                    finished = time.perf_counter()
                    generated = out[0, len(ids):]
                    assert len(generated) == output_tokens
                    return {'ttft_ms': (timer.first - started) * 1000,
                            'total_ms': (finished - started) * 1000,
                            'decode_tokens_per_second': (output_tokens - 1) / (finished - timer.first),
                            'output_tokens': len(generated), 'output_ids': generated.tolist(), 'output': tok.decode(generated.tolist(), skip_special_tokens=False)}
                generate()  # one untimed warm-up at the same shape, with a fresh KV cache
                torch.cuda.reset_peak_memory_stats()
                measured = generate()
            else:
                def decide():
                    torch.cuda.synchronize()
                    started = time.perf_counter()
                    with torch.inference_mode():
                        out = agent.predict(payload) if entry['type'] == 'tinyjev' else agent.predict(state, QUESTION)
                    torch.cuda.synchronize()
                    return {'total_ms': (time.perf_counter() - started) * 1000,
                            'ttft_ms': None, 'output_tokens': None, 'output': out}
                decide()
                torch.cuda.reset_peak_memory_stats()
                measured = decide()
            result.update(measured, peak_allocated_gib=torch.cuda.max_memory_allocated() / 1024**3,
                          peak_reserved_gib=torch.cuda.max_memory_reserved() / 1024**3)
            update(result, 'completed')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--spec', required=True)
    parser.add_argument('--state', required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--model-index', type=int)
    args = parser.parse_args()
    import torch
    torch.manual_seed(0)
    torch.set_num_threads(4)
    spec = json.loads(Path(args.spec).read_text())
    state_file = Path(args.state)
    output_dir = state_file.parent
    repo = Path(__file__).resolve().parent.parent
    source = repo / spec['source']
    data = json.loads(source.read_text())
    # Existing observations first, then the remaining captured task state. No synthetic padding.
    text = '\n'.join(json.dumps(row['modelData']['rawFacts'], ensure_ascii=False, indent=2) for row in data)
    if args.model_index is not None:
        def update(result, status):
            file = output_dir / f"{args.model_index}-results.json"
            rows = json.loads(file.read_text()) if file.exists() else []
            key = (result['target_input_tokens'], result['requested_output_tokens'])
            rows = [r for r in rows if (r['target_input_tokens'], r['requested_output_tokens']) != key]
            rows.append({**result, 'status': status})
            atomic_json(file, rows)
            print(json.dumps({'model': result['model'], 'input': key[0], 'output': key[1], 'status': status,
                              'ms': result.get('total_ms')}), flush=True)
        run_model(spec['models'][args.model_index], spec, text, output_dir, update)
        return 0
    assert torch.cuda.is_available(), 'GPU required'
    record = {'name': spec['name'], 'commit': args.commit, 'status': 'running', 'spec': spec,
              'source_sha256': hashlib.sha256(source.read_bytes()).hexdigest(),
              'environment': {'python': platform.python_version(), 'torch': torch.__version__,
                'transformers': importlib.metadata.version('transformers'), 'hip': torch.version.hip,
                'gpu': torch.cuda.get_device_name(0), 'device': str(torch.cuda.get_device_properties(0)),
                'packages': {p: importlib.metadata.version(p) for p in ['tinyjev', 'laya', 'tokenizers']},
                'timing': 'local Python inference call, including tokenization and host-to-device transfer through completed GPU output; excludes loading and network',
                'seed': 0, 'thinking': False, 'attention': 'sdpa', 'quantization': None}, 'jobs': []}
    atomic_json(state_file, record)
    # Separate child per model releases all device state, even after a model-specific error.
    import sys
    for i, entry in enumerate(spec['models']):
        job = {'id': entry['id'], 'status': 'running'}
        record['jobs'].append(job)
        atomic_json(state_file, record)
        result = subprocess.run([sys.executable, '-u', __file__, '--spec', args.spec,
                                 '--state', args.state, '--commit', args.commit, '--model-index', str(i)])
        job.update(status='completed', outcome='success' if result.returncode == 0 else 'failure',
                   exit_code=result.returncode)
        atomic_json(state_file, record)
    record['status'] = 'completed' if all(x['outcome'] == 'success' for x in record['jobs']) else 'failed'
    results = []
    for i in range(len(spec['models'])):
        file = output_dir / f'{i}-results.json'
        if file.exists():
            results.extend(json.loads(file.read_text()))
    atomic_json(output_dir / 'results.json', {'run': record, 'results': results})
    atomic_json(state_file, record)
    return 0 if record['status'] == 'completed' else 1


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
