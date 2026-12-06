import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAchievement,
  getRoute,
  metadata,
} from '../../src/competition/achievement-catalog/index.js';
import {
  buildResourceAchievementTasks,
} from '../../src/competition/achievement-catalog/execution.js';
import { validateProtocol } from '../../src/competition/task-engine/protocol/index.js';

const ACHIEVEMENT_IDS = [
  'minecraft:story/smelt_iron',
  'minecraft:story/iron_tools',
  'minecraft:story/obtain_armor',
];
const RESOURCE_CAPABILITIES = [
  'resource:discover',
  'resource:navigate',
  'resource:deploy',
  'resource:collect',
  'resource:craft',
  'resource:smelt',
];

test('the first resource route builds ordered executable contracts without narrowing completion', () => {
  const route = getRoute('route:iron-resource-chain');
  const tasks = buildResourceAchievementTasks({ ids: ACHIEVEMENT_IDS });

  assert.equal(tasks.length, 3);
  assert.deepEqual(tasks.map(task => task.goal.id), ACHIEVEMENT_IDS);
  const expected = [
    { item: 'minecraft:iron_ingot', stageId: 'stage:story/smelt_iron' },
    { item: 'minecraft:iron_pickaxe', stageId: 'stage:story/iron_tools' },
    { item: 'minecraft:iron_boots', stageId: 'stage:story/obtain_armor' },
  ];

  for (const [index, task] of tasks.entries()) {
    const spec = getAchievement(ACHIEVEMENT_IDS[index]);
    const routeRef = spec.routes.find(entry => entry.id === route.id);
    assert.equal(task.contentStatus, 'implemented');
    assert.equal(task.liveVerificationStatus, 'not_verified');
    assert.equal(task.catalogVersion, metadata.catalogVersion);
    assert.equal(task.goal.contentStatus, 'implemented');
    assert.deepEqual(task.goal.completion, spec.completion);
    assert.deepEqual(task.goal.requiredCapabilities, RESOURCE_CAPABILITIES);
    assert.equal(task.stageId, expected[index].stageId);
    assert.equal(task.target.kind, 'item');
    assert.equal(task.target.item, expected[index].item);
    assert.equal(task.target.quantity, 1);
    assert.equal(task.target.mode, 'total');
    assert.equal(task.route.id, route.id);
    assert.deepEqual(task.route.stageIds, routeRef.stageIds);
    assert.deepEqual(validateProtocol('AchievementSpec', task.goal), task.goal);
    assert.ok(task.backendSources.some(source =>
      source.document === 'cairn-fork/src/competition/task-engine/executor.js'));
    assert.ok(task.backendSources.some(source =>
      source.document === 'cairn-fork/src/competition/task-engine/bridge/resource-backend.js'));
  }

  assert.deepEqual(tasks[0].requirements, {
    smeltedThisRun: { item: 'iron_ingot', count: 1, furnaceType: 'furnace' },
  });
  assert.deepEqual(tasks[1].requirements, { craftedThisRun: true });
  assert.deepEqual(tasks[2].requirements, { craftedThisRun: true });

  // The route picks boots, while the original obtain_armor completion remains
  // the generic advancement event rather than a boots-only requirement.
  assert.equal(tasks[2].route.target.item, 'minecraft:iron_boots');
  assert.deepEqual(tasks[2].goal.completion, getAchievement(ACHIEVEMENT_IDS[2]).completion);
});

test('external eligibility is accepted only with an explicit reliable evidence list', () => {
  const external = new Map([
    [ACHIEVEMENT_IDS[0], {
      eligibility: 'eligible',
      eligibilityEvidenceIds: ['external:judge/smelt_iron'],
    }],
    [ACHIEVEMENT_IDS[1], {
      eligibility: 'ineligible',
      eligibilityEvidenceIds: ['external:judge/iron_tools'],
    }],
  ]);
  const tasks = buildResourceAchievementTasks({
    ids: ACHIEVEMENT_IDS,
    eligibilityByGoal: external,
  });

  assert.equal(tasks[0].goal.eligibility, 'eligible');
  assert.deepEqual(tasks[0].goal.eligibilityEvidenceIds, ['external:judge/smelt_iron']);
  assert.equal(tasks[1].goal.eligibility, 'ineligible');
  assert.deepEqual(tasks[1].goal.eligibilityEvidenceIds, ['external:judge/iron_tools']);
  assert.equal(tasks[2].goal.eligibility, 'unknown');
  assert.deepEqual(tasks[2].goal.eligibilityEvidenceIds, []);
});

test('missing or malformed external eligibility stays unknown and discards evidence', () => {
  const tasks = buildResourceAchievementTasks({
    ids: ACHIEVEMENT_IDS,
    eligibilityByGoal: {
      [ACHIEVEMENT_IDS[0]]: { eligibility: 'eligible', eligibilityEvidenceIds: [] },
      [ACHIEVEMENT_IDS[1]]: { eligibility: 'eligible', eligibilityEvidenceIds: ['not a valid id'] },
      [ACHIEVEMENT_IDS[2]]: {
        eligibility: 'unknown',
        eligibilityEvidenceIds: ['external:must-not-survive'],
      },
    },
  });

  for (const task of tasks) {
    assert.equal(task.goal.eligibility, 'unknown');
    assert.deepEqual(task.goal.eligibilityEvidenceIds, []);
  }
});

test('building execution contracts does not mutate the declared static catalog', () => {
  const before = structuredClone(getAchievement(ACHIEVEMENT_IDS[2]));
  buildResourceAchievementTasks({ ids: [ACHIEVEMENT_IDS[2]] });

  assert.deepEqual(getAchievement(ACHIEVEMENT_IDS[2]), before);
  assert.equal(getAchievement(ACHIEVEMENT_IDS[2]).contentStatus, 'declared');
  assert.equal(metadata.status.execution, 'declared');
  assert.equal(metadata.status.liveVerification, 'declared');
});

test('unsupported, duplicate, and empty achievement lists fail explicitly', () => {
  for (const [options, code] of [
    [{ ids: [] }, 'invalid_achievement_ids'],
    [{ ids: [ACHIEVEMENT_IDS[0], ACHIEVEMENT_IDS[0]] }, 'duplicate_resource_achievement'],
    [{ ids: ['minecraft:story/mine_stone'] }, 'unsupported_resource_achievement'],
  ]) {
    assert.throws(() => buildResourceAchievementTasks(options), error => error.code === code);
  }
});
