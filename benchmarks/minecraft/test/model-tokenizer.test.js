import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conservativeByteContextPolicy, createModelTokenizer } from '../src/model-tokenizer.js';

function fakeHelper({ hangCounts = false, hangClose = false } = {}) {
  let spawnCount = 0, requestCount = 0, closed = false, killed = false, childRef;
  const spawnProcess = () => {
    spawnCount++;
    const child = childRef = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const request = JSON.parse(String(chunk));
        requestCount++;
        if ((hangCounts && request.type === 'count') || (hangClose && request.type === 'close')) {
          callback(); return;
        }
        const response = request.type === 'ready' ? { ready: true, tokenizerId: 'fake-local' }
          : request.type === 'count' ? { count: request.messages.length * 7 } : { closed: true };
        if (request.type === 'close') closed = true;
        child.stdout.write(JSON.stringify(response) + '\n');
        callback();
      },
      final(callback) { if (!hangClose) setImmediate(() => child.emit('exit', 0, null)); callback(); },
    });
    child.kill = () => { killed = true; setImmediate(() => child.emit('exit', null, 'SIGTERM')); };
    return child;
  };
  return { spawnProcess, state: () => ({ spawnCount, requestCount, closed, killed }), get child() { return childRef; } };
}

test('model tokenizer uses one persistent JSONL helper and closes it', async () => {
  const fake = fakeHelper();
  const tokenizer = await createModelTokenizer({ directory: 'fake-model', python: 'python',
    spawnProcess: fake.spawnProcess });
  assert.equal(tokenizer.mode, 'huggingface');
  assert.equal(tokenizer.tokenizerId, 'fake-local');
  assert.equal(await tokenizer.countMessages([{ role: 'user', content: 'a' }]), 7);
  assert.equal(await tokenizer.countMessages([{ role: 'user', content: 'b' }]), 7);
  await tokenizer.close();
  assert.deepEqual(fake.state(), { spawnCount: 1, requestCount: 4, closed: true, killed: false });
});

test('a hung count times out, kills the helper, and rejects instead of hanging', { timeout: 1000 }, async () => {
  const fake = fakeHelper({ hangCounts: true });
  const tokenizer = await createModelTokenizer({ directory: 'fake-model', spawnProcess: fake.spawnProcess,
    requestTimeoutMs: 25 });
  await assert.rejects(tokenizer.countMessages([{ role: 'user', content: 'hang' }]),
    { code: 'tokenizer_helper_request_timeout' });
  assert.equal(fake.state().killed, true);
  await tokenizer.close();
});

test('stdin EPIPE rejects pending count without an unhandled stream error', async () => {
  const fake = fakeHelper({ hangCounts: true });
  const tokenizer = await createModelTokenizer({ directory: 'fake-model', spawnProcess: fake.spawnProcess });
  const counting = tokenizer.countMessages([{ role: 'user', content: 'pending' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotThrow(() => fake.child.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })));
  await assert.rejects(counting, { code: 'tokenizer_helper_stdin_failed' });
  await tokenizer.close();
});

test('close has its own bounded wait when the helper ignores close and stdin EOF', async () => {
  const fake = fakeHelper({ hangClose: true });
  const tokenizer = await createModelTokenizer({ directory: 'fake-model', spawnProcess: fake.spawnProcess,
    closeTimeoutMs: 30 });
  const started = Date.now();
  await tokenizer.close();
  assert.ok(Date.now() - started < 250);
  assert.equal(fake.state().killed, true);
});

test('unconfigured model tokenizer returns an explicit conservative byte bound', async () => {
  const tokenizer = await createModelTokenizer({});
  const messages = [{ role: 'user', content: 'hello' }];
  assert.equal(tokenizer.mode, 'utf8-byte-upper-bound');
  assert.equal(tokenizer.tokenizerId, 'utf8-bytes-conservative-bound/v1');
  assert.equal(await tokenizer.countMessages(messages), Buffer.byteLength(JSON.stringify(messages), 'utf8'));
  await tokenizer.close();
});

test('byte fallback hard ceiling is capped below the hard token limit by template margin', () => {
  const policy = conservativeByteContextPolicy();
  assert.equal(policy.maxInputBytes, 3584);
  assert.equal(policy.hardMaxInputBytes, 3584);
  assert.ok(policy.hardMaxInputBytes < 4096);
});

test('real local Transformers tokenizer loads, counts chat-template tokens, and closes', {
  skip: process.env.TASK_ENGINE_RUN_REAL_TOKENIZER_TEST !== '1', timeout: 30000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'task-tokenizer-local-'));
  let tokenizer;
  try {
    const buildFixture = String.raw`
import json, os, sys
from tokenizers import Tokenizer
from tokenizers.models import WordLevel
from tokenizers.pre_tokenizers import Whitespace
from transformers import PreTrainedTokenizerFast

directory = sys.argv[1]
vocab = {"[UNK]": 0, "[BOS]": 1, "[EOS]": 2, "user": 3, "assistant": 4,
         "hello": 5, "world": 6, "think": 7}
raw = Tokenizer(WordLevel(vocab, unk_token="[UNK]"))
raw.pre_tokenizer = Whitespace()
tokenizer = PreTrainedTokenizerFast(tokenizer_object=raw, unk_token="[UNK]",
                                    bos_token="[BOS]", eos_token="[EOS]")
tokenizer.chat_template = "{% for message in messages %}{{ bos_token }} {{ message['role'] }} {{ message['content'] }}{% if not loop.last %} {{ eos_token }}{% endif %}{% endfor %}{% if add_generation_prompt %} {{ bos_token }} assistant{% endif %}{% if enable_thinking %} think{% endif %}"
tokenizer.save_pretrained(directory)
config_path = os.path.join(directory, "tokenizer_config.json")
with open(config_path, encoding="utf-8") as source:
    config = json.load(source)
config["enable_thinking"] = True
with open(config_path, "w", encoding="utf-8") as target:
    json.dump(config, target)
messages = [{"role": "user", "content": "hello world"}]
expected = len(tokenizer.apply_chat_template(messages, tokenize=True,
                                             add_generation_prompt=True,
                                             enable_thinking=True))
with open(os.path.join(directory, "expected.json"), "w", encoding="utf-8") as target:
    json.dump({"count": expected}, target)
`;
    execFileSync(process.env.TASK_ENGINE_TOKENIZER_PYTHON ?? 'python', ['-c', buildFixture, directory],
      { stdio: 'pipe' });
    const expected = JSON.parse(await readFile(join(directory, 'expected.json'), 'utf8')).count;
    tokenizer = await createModelTokenizer({ directory,
      python: process.env.TASK_ENGINE_TOKENIZER_PYTHON ?? 'python' });
    assert.equal(tokenizer.mode, 'huggingface');
    assert.equal(tokenizer.tokenizerId, 'huggingface-local:' + directory);
    assert.equal(await tokenizer.countMessages([{ role: 'user', content: 'hello world' }]), expected);
  } finally {
    await tokenizer?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
