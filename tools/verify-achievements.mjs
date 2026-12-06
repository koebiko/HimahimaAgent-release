#!/usr/bin/env node
// Record live verification for achievements the agent actually completed.
//
// A successful benchmark report is the only accepted evidence: the judge is re-run on the
// report's final state, the achievement id is taken from the task descriptor the agent ran, and
// the catalog coverage counters are updated from the resulting records. Nothing is marked
// verified from an inventory claim, a timeout, or an unverified verdict.
//
// Usage:
//   node tools/verify-achievements.mjs --report <path.json[.gz]> [--report ...] [--allow-restored] [--dry-run]
//   node tools/verify-achievements.mjs --list
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { evaluate } from '../benchmarks/minecraft/src/evaluator.js';
import { getTask } from '../benchmarks/minecraft/src/tasks.js';
import { getAchievement } from '../cairn-fork/src/competition/achievement-catalog/index.js';
// Which scored achievement each benchmark task proves. Kept here so the verifier runs against
// any archived checkout, including ones that predate this tool.
const ACHIEVEMENT_FOR_TASK = Object.freeze({
  '07_iron_pickaxe': 'minecraft:story/iron_tools',
  '08_diamond': 'minecraft:story/mine_diamond',
  diamond_pickaxe: 'minecraft:story/mine_diamond',
  underground_diamond: 'minecraft:story/shiny_gear',
  survival_mainline: 'minecraft:story/enter_the_end',
});
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = path.join(ROOT, 'cairn-fork/src/competition/achievement-catalog');
const VERIFICATION_FILE = path.join(CATALOG, 'verification.json');
const COVERAGE_FILE = path.join(CATALOG, 'coverage.json');

export function readReport(file) {
  const raw = fs.readFileSync(file);
  const text = file.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  return JSON.parse(text);
}

/** Judge a report and return the verification record, or a refusal with a reason. */
export function verificationFor(report, { reportPath = null, allowRestored = false, now = () => new Date().toISOString() } = {}) {
  if (!report || typeof report !== 'object') return { ok: false, reason: 'invalid_report' };
  if (report.restored === true && !allowRestored) return { ok: false, reason: 'restored_run' };
  const taskId = report.taskId;
  if (typeof taskId !== 'string') return { ok: false, reason: 'missing_task' };
  let task;
  try { task = getTask(taskId); } catch { return { ok: false, reason: 'unknown_task' }; }
  const finalState = report.state ?? report.observations?.at(-1)?.state;
  if (!finalState) return { ok: false, reason: 'missing_state' };
  // The runner stores evidence beside the observations, not inside them: re-judge with the
  // report's own evidence list so the verdict is recomputed, not trusted.
  const state = { ...finalState, evidence: report.evidence ?? finalState.evidence ?? [] };
  const verdict = evaluate(task, state, { runId: report.runId, deadlineMs: report.budgetMs ?? Infinity });
  if (verdict.outcome !== 'success') return { ok: false, reason: `not_success:${verdict.outcome}` };
  const achievementId = report.goal?.goal?.id ?? ACHIEVEMENT_FOR_TASK[taskId] ?? null;
  if (typeof achievementId !== 'string') return { ok: false, reason: 'missing_achievement' };
  if (!getAchievement(achievementId)) return { ok: false, reason: 'not_scored_achievement' };
  return {
    ok: true,
    record: {
      achievementId, taskId, runId: report.runId ?? null,
      commit: report.codeProvenance?.commit ?? report.provenance?.code?.revisions?.['.'] ?? null,
      reportPath, verifiedAt: now(), restored: report.restored === true,
      elapsedMs: Number.isFinite(report.taskElapsedMs) ? Math.round(report.taskElapsedMs) : null,
      stages: (verdict.stages ?? []).map(stage => ({ group: stage.group ?? null, observed: stage.observed ?? null,
        met: stage.met === true })),
    },
  };
}

export function mergeRecords(existing, incoming) {
  const byKey = new Map();
  for (const record of [...existing, ...incoming]) {
    if (!record?.achievementId || !record?.runId) continue;
    byKey.set(`${record.achievementId}:${record.runId}`, record);
  }
  return [...byKey.values()].sort((left, right) =>
    left.achievementId.localeCompare(right.achievementId) || String(left.runId).localeCompare(String(right.runId)));
}

export function applyCoverage(coverage, records) {
  const ids = [...new Set(records.map(record => record.achievementId))].sort();
  return { ...coverage, counts: { ...coverage.counts, verifiedAchievements: ids.length }, verifiedAchievementIds: ids };
}

function parseArgs(argv) {
  const options = { reports: [], allowRestored: false, dryRun: false, list: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--report') options.reports.push(argv[++index]);
    else if (arg === '--allow-restored') options.allowRestored = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--list') options.list = true;
    else throw new Error(`unknown_argument:${arg}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const existing = fs.existsSync(VERIFICATION_FILE) ? JSON.parse(fs.readFileSync(VERIFICATION_FILE, 'utf8')) : [];
  if (options.list) {
    console.log(JSON.stringify({ records: existing, verified: [...new Set(existing.map(r => r.achievementId))] }, null, 2));
    return;
  }
  if (!options.reports.length) throw new Error('no_reports');
  const accepted = [], refused = [];
  for (const file of options.reports) {
    const absolute = path.resolve(file);
    const result = verificationFor(readReport(absolute), { reportPath: absolute, allowRestored: options.allowRestored });
    if (result.ok) accepted.push(result.record);
    else refused.push({ report: absolute, reason: result.reason });
  }
  const records = mergeRecords(existing, accepted);
  const coverage = applyCoverage(JSON.parse(fs.readFileSync(COVERAGE_FILE, 'utf8')), records);
  if (!options.dryRun) {
    fs.writeFileSync(VERIFICATION_FILE, `${JSON.stringify(records, null, 2)}\n`);
    fs.writeFileSync(COVERAGE_FILE, `${JSON.stringify(coverage, null, 2)}\n`);
  }
  console.log(JSON.stringify({ accepted: accepted.length, refused, verifiedAchievements: coverage.counts.verifiedAchievements,
    verifiedAchievementIds: coverage.verifiedAchievementIds, dryRun: options.dryRun }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
