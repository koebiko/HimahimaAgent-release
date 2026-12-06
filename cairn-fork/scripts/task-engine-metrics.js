import fs from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { createRunMetrics, forecastSerialJobs } from '../src/competition/task-engine/metrics/index.js';

const [mode, input, output] = process.argv.slice(2);
if (!['forecast', 'summarize'].includes(mode) || !input) {
  console.error('Usage: node cairn-fork/scripts/task-engine-metrics.js forecast|summarize input.json[.gz] [output.json]');
  process.exitCode = 2;
} else {
  const bytes = await fs.readFile(input);
  if (bytes.length > 64 * 1024 * 1024) throw new Error('metrics_input_too_large');
  const text = (input.endsWith('.gz') ? gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes).toString('utf8');
  const data = JSON.parse(text);
  let result;
  if (mode === 'forecast') result = forecastSerialJobs(data.jobs);
  else {
    let at = 0;
    const metrics = createRunMetrics({ now: () => at, provenance: data.provenance, policy: data.policy });
    if (!Array.isArray(data.events)) throw new Error('metrics_events_required');
    for (const event of data.events) {
      if (!Number.isFinite(event.atMs) || event.atMs < at) throw new Error('metrics_events_not_monotonic');
      at = event.atMs;
      if (event.type === 'phase_start') metrics.start(event);
      else if (event.type === 'phase_end') metrics.finish(event);
      else if (event.type === 'failure') metrics.failure(event);
      else throw new Error(`unknown_metrics_event:${event.type}`);
    }
    result = metrics.snapshot();
  }
  const serialized = JSON.stringify(result, null, 2) + '\n';
  if (output) await fs.writeFile(output, serialized, { flag: 'wx' });
  else process.stdout.write(serialized);
}
