const DIRECTIONS = [[0,-1],[1,0],[0,1],[-1,0],[1,-1],[1,1],[-1,1],[-1,-1]];

/** Persistent region goals; a visited cell remains legal for transit. */
export function nextExplorationStep(state, position, { distance = 72, segment = 24 } = {}) {
  if (![position?.x, position?.y, position?.z].every(Number.isFinite)) throw new Error('exploration_position_unknown');
  if (!(distance >= segment && segment > 0)) throw new Error('invalid_exploration_distance');
  if (state.dimension !== position.dimension) {
    Object.assign(state, { dimension: position.dimension, direction: 0, destination: null, travelled: 0, failedSegments: 0 });
  }
  if (!state.destination || Math.hypot(state.destination[0]-position.x, state.destination[2]-position.z) <= 3) {
    const [dx,dz] = DIRECTIONS[(state.direction ?? 0) % DIRECTIONS.length], scale = distance / Math.hypot(dx,dz);
    state.destination = [position.x + dx*scale, position.y, position.z + dz*scale];
  }
  const [x,,z] = state.destination, left = Math.hypot(x-position.x,z-position.z), scale = Math.min(segment,left)/left;
  return { destination: [...state.destination], body: { x: position.x+(x-position.x)*scale,
    z: position.z+(z-position.z)*scale, range: 2, timeout: 12000 } };
}

export function recordExplorationStep(state, before, after, succeeded) {
  const moved = after?.dimension === before.dimension ? Math.hypot(after.x-before.x,after.z-before.z) : 0;
  state.travelled = (state.travelled ?? 0) + (Number.isFinite(moved) ? moved : 0);
  if (!succeeded || moved < 2) {
    state.failedSegments = (state.failedSegments ?? 0) + 1;
    state.direction = ((state.direction ?? 0) + 1) % DIRECTIONS.length;
    state.destination = null;
  }
  return moved;
}
