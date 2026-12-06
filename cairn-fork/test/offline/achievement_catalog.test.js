import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  getAchievement,
  getCoverage,
  getCriteriaReference,
  getRawAdvancement,
  getRoute,
  getRuleMetadata,
  getStage,
  listAchievements,
  listRuleMetadata,
  metadata,
} from '../../src/competition/achievement-catalog/index.js';
import { PROTOCOL_VERSION, validateProtocol } from '../../src/competition/task-engine/protocol/index.js';

const expectedResourceAchievements = [
  'minecraft:story/smelt_iron',
  'minecraft:story/iron_tools',
  'minecraft:story/obtain_armor',
];

test('the release catalog reuses game achievement IDs without shipping tournament points', () => {
  assert.equal(metadata.protocolVersion, PROTOCOL_VERSION);
  assert.equal(metadata.contentStatus, 'declared');
  assert.equal(metadata.sources.rules, undefined);
  assert.equal(metadata.counts.achievements, listAchievements().length);
  assert.equal(metadata.counts.nominalScore, 0);
  for (const spec of listAchievements()) {
    assert.equal(spec.score, null);
    assert.equal(spec.eligibility, 'unknown');
    assert.deepEqual(spec.eligibilityEvidenceIds, []);
  }
  const id = 'minecraft:story/smelt_iron';
  assert.equal(getAchievement(id).id, id);
  assert.equal(getAchievement('minecraft:story/not_in_catalog'), null);
  if (listRuleMetadata().length === 0) assert.equal(getRuleMetadata(id), null);
});

test('the included vanilla criteria match their original file hashes', () => {
  const root = new URL('../../src/competition/achievement-catalog/', import.meta.url);
  let found = 0;
  for (const spec of listAchievements()) {
    const reference = getCriteriaReference(spec.id);
    if (!reference) continue;
    const bytes = readFileSync(new URL(reference.path, root));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), reference.sha256);
    assert.ok(getRawAdvancement(spec.id).criteria);
    found++;
  }
  assert.equal(found, metadata.counts.criteriaFiles);
});

test('the initial iron resource route is declared and uses explicit stage targets', () => {
  const route = getRoute('route:iron-resource-chain');
  assert.ok(route);
  assert.equal(route.contentStatus, 'declared');
  assert.deepEqual(route.achievementIds, expectedResourceAchievements);

  const expectedItems = ['minecraft:iron_ingot', 'minecraft:iron_pickaxe', 'minecraft:iron_boots'];
  for (let index = 0; index < expectedResourceAchievements.length; index += 1) {
    const achievementId = expectedResourceAchievements[index];
    const stageId = `stage:story/${achievementId.split('/').at(-1)}`;
    const spec = getAchievement(achievementId);
    const stage = getStage(stageId);

    assert.ok(stage);
    assert.deepEqual(validateProtocol('StageSpec', stage), stage);
    assert.equal(stage.contentStatus, 'declared');
    assert.equal(stage.achievementId, achievementId);
    assert.equal(stage.completion.item, expectedItems[index]);
    assert.deepEqual(spec.routes[0].stageIds, route.stageIds.slice(0, index + 1));
  }
  assert.equal(getCoverage().statuses.liveVerification, 'declared');
  assert.deepEqual(getCoverage().verifiedAchievementIds, []);
});

test('public metadata accessors do not expose mutable catalog records', () => {
  assert.ok(Object.isFrozen(metadata));
  assert.ok(Object.isFrozen(metadata.sources));
  assert.ok(Object.isFrozen(getRuleMetadata('minecraft:story/smelt_iron')));
  assert.ok(Object.isFrozen(getCriteriaReference('minecraft:story/smelt_iron')));
  assert.ok(Object.isFrozen(getRawAdvancement('minecraft:story/smelt_iron')));
  assert.ok(Object.isFrozen(getRoute('route:iron-resource-chain')));
  assert.ok(Object.isFrozen(getStage('stage:story/smelt_iron')));
  assert.ok(Object.isFrozen(getCoverage()));
  assert.ok(Object.isFrozen(getAchievement('minecraft:story/smelt_iron')));
});
