const fill = (block, from, to = from) => ({ block, from, to });
const footY = 130;
const ground = (first, last, near = 11, far = near) => fill('stone', [first, 129, near], [last, 129, far]);
const walls = (first, last, near = 10, far = 12) => [
  fill('bedrock', [first, 125, near], [last, 134, near]),
  fill('bedrock', [first, 125, far], [last, 134, far]),
  fill('bedrock', [first, 125, near], [first, 134, far]),
  fill('bedrock', [last, 125, near], [last, 134, far]),
];
const point = (x, z = 11, y = footY) => [x, y, z];
const eachX = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
const mixed = (first, last) => eachX(first, last).flatMap((x, index) =>
  [130, 131].map((y, height) => ({ pos: point(x, 11, y), block: (index + height) % 2 ? 'stone' : 'dirt' })));
const gap = (first, last) => eachX(first, last).map(x => point(x, 11, 129));
const tools = { stone_shovel: 1, stone_pickaxe: 1 };

const bridge = {
  start: point(9), end: point(18), parkour: false,
  blocks: [...walls(6, 21), ground(7, 11), ground(17, 20)],
  bridge: gap(12, 16), inventory: { cobblestone: 5 },
};
const cuts = mixed(11, 20);
const comboCuts = mixed(16, 17);
const combo = {
  start: point(7), end: point(35), budgetMs: 40000, parkour: false,
  blocks: [
    ...walls(5, 38), ground(6, 22), ground(28, 30), ground(34, 37),
    fill('air', point(9, 12), point(13, 12, 131)), ground(9, 13, 12, 13),
    fill('bedrock', point(8, 13), point(14, 13, 134)),
    fill('bedrock', point(10), point(11, 11, 132)),
    fill('bedrock', point(6, 11, 132), point(37, 12, 132)),
    fill('stone', point(31, 11, 126), point(33, 11, 126)),
    fill('water', point(31, 11, 127), point(33, 11, 129)),
  ],
  cuts: comboCuts, bridge: gap(23, 27), water: 'deep',
  waterCells: eachX(31, 33).map(x => point(x, 11, 129)),
  inventory: { ...tools, cobblestone: 5 }, held: 'stone_pickaxe',
};

export const navigationFixtures = [
  { id: 'wall-step', start: point(8), end: point(16, 11, 131), budgetMs: 6000,
    blocks: [ground(6, 18, 8, 15), fill('bedrock', point(11, 9), point(11, 13, 132)),
      fill('stone', point(15, 10), point(17, 12))],
    protected: eachX(9, 13).map(z => [11, 130, z]) },
  { id: 'mixed-dig', start: point(8), end: point(23), budgetMs: 40000, cuts,
    blocks: [...walls(6, 26), ground(7, 25), fill('bedrock', point(7, 11, 132), point(25, 11, 132))],
    inventory: tools, held: 'stone_pickaxe' },
  { id: 'bridge-five', ...bridge, budgetMs: 7000 },
  { id: 'shallow-seven', start: point(8), end: point(19), budgetMs: 14000, water: 'shallow', parkour: false,
    blocks: [...walls(6, 22), ground(7, 20), fill('stone', point(10, 11, 128), point(16, 11, 128)),
      fill('water', point(10, 11, 129), point(16, 11, 129))],
    waterCells: eachX(10, 16).map(x => point(x, 11, 129)) },
  { id: 'deep-fourteen', start: point(8), end: point(23, 15), budgetMs: 20000, water: 'deep',
    blocks: [
      ...walls(6, 25, 10, 16), ground(7, 8, 11, 14),
      fill('stone', point(9, 11, 126), point(22, 14, 126)),
      fill('bedrock', point(23, 11, 126), point(23, 14, 133)),
      fill('bedrock', point(8, 15, 125), point(22, 15, 133)),
      ground(23, 24, 15, 15),
      fill('water', point(9, 11, 127), point(22, 14, 129)),
      fill('water', point(22, 15, 127), point(22, 15, 129)),
      fill('air', point(22, 15), point(22, 15, 133)),
    ],
    waterCells: eachX(9, 22).map(x => point(x, 12, 129)) },
  { id: 'combo-forward', ...combo },
  { id: 'combo-reverse', ...combo, start: combo.end, end: combo.start },
  { id: 'sealed', start: point(8), end: point(15), budgetMs: 15000, expected: 'no_path',
    blocks: [...walls(6, 18), ground(7, 17), fill('bedrock', point(11, 11, 129), point(11, 11, 134))] },
  { id: 'bridge-no-stock', ...bridge, inventory: { cobblestone: 2 }, budgetMs: 10000, expected: 'missing_material' },
  { id: 'bridge-cancel', ...bridge, budgetMs: 7000, expected: 'cancelled', cancelOnPlace: true },
];

export const combatFixtures = [
  { id: 'zombie-during-dig', mob: 'zombie', interrupted: 'dig', expected: 'hit_and_resume', budgetMs: 2000 },
  { id: 'spider-during-move', mob: 'spider', interrupted: 'move', expected: 'hit_and_resume', budgetMs: 2000 },
  { id: 'creeper-retreat', mob: 'creeper', expected: 'retreat', budgetMs: 2000 },
  { id: 'zombie-behind-wall', mob: 'zombie', expected: 'ignore', budgetMs: 2000 },
  { id: 'target-disappears', mob: 'zombie', expected: 'resume_without_hit', budgetMs: 2000 },
];

export function verifyCombat(fixture, events) {
  const threat = events.findIndex(event => event.kind === 'threat');
  const stop = events.findIndex(event => event.kind === 'stopped' && event.action === fixture.interrupted);
  const sword = events.findIndex(event => event.kind === 'equipped' && event.item === 'stone_sword');
  const disengaged = events.findIndex(event => event.kind === 'disengaged');
  const resume = events.findIndex(event => event.kind === 'resumed'
    && (!fixture.interrupted || event.action === fixture.interrupted));
  const inTime = index => threat >= 0 && index > threat && events[index].ms - events[threat].ms <= fixture.budgetMs;
  const swing = events.findIndex(event => event.kind === 'swung');
  const hit = events.findIndex(event => event.kind === 'damage' && threat >= 0 && event.target === events[threat].target
    && event.healthAfter < event.healthBefore);
  if (fixture.expected === 'hit_and_resume') return threat >= 0 && stop > threat && sword > stop
    && swing > sword && hit > swing && inTime(hit) && disengaged > hit && resume > disengaged;
  if (fixture.expected === 'retreat') return swing < 0 && inTime(events.findIndex(event =>
    event.kind === 'separation' && event.distance >= 8));
  if (fixture.expected === 'resume_without_hit') return threat >= 0 && sword > threat
    && disengaged > sword && resume > disengaged && swing < 0;
  return swing < 0 && sword < 0 && events.some(event => event.kind === 'original_action_completed');
}


export const harnessCombatFixtures = [
  { id: 'zombie-during-dig', mob: 'zombie', interrupted: 'dig' },
  { id: 'zombie-during-move', mob: 'zombie', interrupted: 'move_to' },
  { id: 'spider-during-move', mob: 'spider', interrupted: 'move_to' },
  { id: 'low-health-during-combat', mob: 'zombie', interrupted: 'dig' },
  { id: 'creeper-during-combat', mob: 'zombie', interrupted: 'dig' },
  { id: 'creeper-with-low-health', mob: 'zombie', interrupted: 'dig' },
  { id: 'far-zombie', mob: 'zombie', interrupted: 'dig' },
  { id: 'wall-zombie', mob: 'zombie', interrupted: 'dig' },
  { id: 'vanishing-zombie', mob: 'zombie', interrupted: 'dig' },
  { id: 'escape-blocked', mob: 'zombie' },
];

export function verifyCombatHandoff(scene, record) {
  const { trace, evidence, stops, modelCalls, visibleAt, firstHurtAt, openedAt, lowAt, lowOrigin, droppedAt,
    secondaryAt, recoverAt, killedCreeper, idle, onGround, outcome, oreRemoved } = record;
  const dispatched = trace.filter(entry => entry.event === 'action_dispatched');
  const swings = dispatched.filter(entry => entry.route === 'control' && entry.body.hit);
  const swing = swings[0];
  const resume = trace.find(entry => entry.event === 'task_resumed');
  const confirm = trace.find(entry => entry.event === 'stop_confirmed');
  const sword = dispatched.find(entry => entry.route === 'equip' && entry.body.item.endsWith('_sword'));
  const cut = trace.filter(entry => entry.event === 'step_receipt' && entry.route === 'dig' && entry.acknowledged);
  const damaged = evidence.find(sample => sample.mobHealth !== null && sample.mobHealth < sample.initialMobHealth);
  const check = { noModels: modelCalls === 0, idle: idle && onGround, completed: outcome.ok && oreRemoved,
    witnessed: Number.isFinite(visibleAt) && !evidence.some(sample => sample.error) };
  const span = (a, b) => a && b ? Math.hypot(...a.map((value, axis) => value - b[axis])) : NaN;
  if (scene.id === 'far-zombie' || scene.id === 'wall-zombie') {
    return { ...check, noPreemption: !confirm && !sword && !swing && cut.length === 1 };
  }
  if (scene.id === 'vanishing-zombie') {
    return { ...check, confirmedBeforeSword: confirm?.ms <= sword?.ms, targetGone: droppedAt >= sword?.ms,
      noSwing: !swing, resumed: resume?.ms >= droppedAt };
  }
  if (['escape-blocked', 'low-health-during-combat', 'creeper-with-low-health'].includes(scene.id)) {
    const initial = evidence.find(sample => sample.ms >= lowAt && sample.mobPos);
    const retreat = evidence.find(sample => sample.ms >= lowAt && span(sample.playerPos, lowOrigin) >= 0.5
      && span(sample.playerPos, sample.mobPos) > span(lowOrigin, initial?.mobPos) + 0.15);
    const safe = evidence.find(sample => sample.ms >= retreat?.ms && span(sample.playerPos, sample.mobPos) >= 9);
    const recovery = { ...check, noFurtherSwing: swings.every(entry => entry.ms < lowAt),
      retreat: Boolean(retreat), safeAndResumed: Boolean(safe && recoverAt !== undefined && resume?.ms >= safe.ms) };
    if (scene.id === 'escape-blocked') {
      const blocked = trace.find(entry => entry.event === 'combat_ended' && entry.reason === 'escape_blocked');
      return { ...recovery, blockedInTime: blocked?.ms - lowAt <= 3000 && blocked?.ms >= lowAt,
        waitedForExit: openedAt >= blocked?.ms && retreat?.ms >= openedAt
          && !dispatched.some(entry => entry.ms >= lowAt && entry.ms < openedAt && ['control', 'dig', 'move_to'].includes(entry.route)) };
    }
    return { ...recovery, retreatInTime: retreat?.ms - lowAt <= 2000,
      ...(scene.id === 'creeper-with-low-health' ? { creeperPresent: Number.isFinite(secondaryAt) && secondaryAt <= lowAt } : {}) };
  }
  if (scene.id === 'creeper-during-combat') {
    const creeperSwing = trace.find(entry => entry.event === 'combat_swing' && entry.name === 'creeper' && entry.ms >= secondaryAt);
    const kite = evidence.find(sample => sample.ms > creeperSwing?.ms && span(sample.playerPos, sample.mobPos) >= 7.5);
    const finished = trace.find(entry => entry.event === 'combat_ended' && entry.ms > kite?.ms);
    return { ...check, hitCreeper: Boolean(creeperSwing), kited: Boolean(kite), resumed: resume?.ms >= finished?.ms,
      creeperKilled: killedCreeper && evidence.some(sample => sample.ms > kite?.ms && sample.mobPos === null) };
  }
  const interrupted = stops.some(stop => stop.action === scene.interrupted && stop.released && stop.end <= confirm?.ms);
  const fenced = interrupted && confirm?.ms <= sword?.ms && sword?.ms <= swing?.ms;
  if (scene.interrupted === 'move_to') {
    const move = dispatched.find(entry => !entry.tactical && entry.ms >= resume?.ms
      && (entry.route === 'move_to' || entry.route === 'control' && entry.body.forward));
    const afterStop = interrupted && (!sword || sword.ms >= confirm?.ms) && (!swing || swing.ms >= sword?.ms);
    return { ...check, fenced: afterStop, resumedMovement: Boolean(move), pursuitBounded: evidence.filter(sample =>
      sample.ms >= confirm?.ms && sample.ms < resume?.ms).every(sample => span(sample.playerPos,
        evidence.find(point => point.ms >= confirm?.ms)?.playerPos) <= 5) };
  }
  return { ...check, fenced, hitInTime: damaged?.mobHealthAt - visibleAt <= 2000 && damaged?.mobHealthAt >= swing?.ms,
    beforeHurt: !firstHurtAt || damaged?.mobHealthAt < firstHurtAt, resumedDig: cut[0]?.ms > resume?.ms
      && cut[0]?.receipt?.tool === 'stone_pickaxe' };
}
