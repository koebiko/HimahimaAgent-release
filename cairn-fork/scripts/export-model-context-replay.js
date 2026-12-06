import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createModelRequest } from '../src/competition/task-engine/context/model-view.js';
import { DECISION_PROMPT_VERSION } from '../src/competition/task-engine/decision/prompts/index.js';
import { parseModelReply } from '../src/competition/task-engine/decision/model-reply.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const directory = path.join(root, 'benchmarks/minecraft/reports/context-production-replay-20261116');
const fixtures = JSON.parse(fs.readFileSync(new URL('../test/fixtures/task-engine/model-context-replay.json', import.meta.url)));
fs.mkdirSync(directory, { recursive: true });
const cases = fixtures.map((fixture, index) => {
  const context = { ...fixture.context, promptVersion: DECISION_PROMPT_VERSION };
  const modelRequest = createModelRequest({ ...fixture, context });
  return { case: index + 1, sourceRunId: fixture.provenance.runId,
    context, bindings: modelRequest.bindings,
    body: { ...fixture.generationParameters, messages: modelRequest.messages },
    baseline: fixture.baseline };
});
const files = ['context/model-view.js','context/index.js','context/budget.js','context/relevance.js','context/projections.js',
  'bridge/model-facts.js','controller.js','decision/index.js','decision/model-reply.js','decision/prompts/index.js'];
const codeSha256 = createHash('sha256').update(files.map(file => fs.readFileSync(new URL(`../src/competition/task-engine/${file}`, import.meta.url))).join('\n')).digest('hex');
const resultsPath = path.join(directory, 'results.json');
if (fs.existsSync(resultsPath)) {
  const recorded = JSON.parse(fs.readFileSync(path.join(directory, 'requests.json')));
  const results = JSON.parse(fs.readFileSync(resultsPath));
  for (const result of results) {
    const entry = cases[result.case - 1];
    if (JSON.stringify(entry.body.messages) !== JSON.stringify(recorded[result.case-1].body.messages)) {
      throw new Error('Current messages differ from the messages actually replayed. Preserve the old run.');
    }
    if (result.status !== 'completed') throw new Error(`Replay ${result.case}: ${result.error}`);
    const decision = parseModelReply(result.response.choices[0].message.content, entry);
    result.validatedDecision = { action: decision.action, candidateId: decision.candidateId, reasonCode: decision.reason };
  }
  fs.writeFileSync(path.join(directory, 'validated-results.json'), JSON.stringify(results, null, 2));
  fs.writeFileSync(path.join(directory, 'validation.json'), JSON.stringify({currentCodeSha256:codeSha256,
    currentMessagesMatchRecorded:true,validReplies:results.length},null,2));
  console.log(JSON.stringify({ validated: results.length, directory }));
} else {
  fs.writeFileSync(path.join(directory, 'requests.json'), JSON.stringify(cases, null, 2));
  fs.writeFileSync(path.join(directory, 'provenance.json'), JSON.stringify({ promptVersion: DECISION_PROMPT_VERSION,
    codeSha256, codeFiles:files, fixtures: fixtures.map(f => f.provenance), maxCalls:2, timeoutSeconds:30,
    changes:'Production message builder with readable evidence and example output; no game execution.' }, null, 2));
  for (const entry of cases) fs.writeFileSync(path.join(directory, `context-${entry.case}.json`), entry.body.messages[1].content);
  console.log(JSON.stringify({ exported:cases.length, codeSha256, directory }));
}
