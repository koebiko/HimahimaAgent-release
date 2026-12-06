export function compileLatencySpec(raw) {
  const fail = () => { throw new Error('invalid model-latency spec'); };
  const safePath = s => typeof s === 'string' && s.length > 0 && !s.includes('..') && !s.includes('\\') && !s.startsWith('/') && !s.includes(':');
  const sizes = (s, max) => Array.isArray(s) && s.length > 0 && s.length <= 4 && new Set(s).size === s.length && s.every(n => Number.isInteger(n) && n > 0 && n <= max);
  if (raw.schema !== 1 || !/^[\w.-]+$/.test(raw.name) || raw.modelRoot !== '~/mc-models' || !safePath(raw.source)
    || !sizes(raw.inputTokens, 4096) || !sizes(raw.outputTokens, 256) || raw.warmups !== 1 || raw.repeats !== 1
    || !Number.isInteger(raw.timeoutSeconds) || raw.timeoutSeconds < 60 || raw.timeoutSeconds > 1800
    || !Array.isArray(raw.models) || !raw.models.length || raw.models.length > 6) fail();
  const ids = new Set();
  if (raw.acceleratedKernels !== undefined && typeof raw.acceleratedKernels !== 'boolean') fail();
  if (raw.inputArtifacts !== undefined && !safePath(raw.inputArtifacts)) fail();
  if (raw.acceleratedKernels && (!raw.inputArtifacts || raw.models.some(m => m.type !== 'causal'))) fail();
  for (const m of raw.models) {
    if (!/^[\w.-]+$/.test(m.id) || ids.has(m.id) || !safePath(m.directory) || m.directory.includes('/') || !['causal', 'tinyjev', 'laya'].includes(m.type)) fail();
    ids.add(m.id);
  }
  return structuredClone(raw);
}
