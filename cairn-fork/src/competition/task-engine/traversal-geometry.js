import minecraftData from 'minecraft-data';

const data = minecraftData('1.21.11');
const COLLISION = data.blockCollisionShapes;
const WATER = new Set(['water', 'bubble_column', 'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']);
const HAZARDS = new Set([
  'lava', 'flowing_lava', 'magma_block', 'powder_snow', 'campfire', 'soul_campfire',
  'cactus', 'fire', 'sweet_berry_bush', 'wither_rose', 'bubble_column',
]);

function normalizedName(block) {
  if (typeof block?.name !== 'string') return null;
  return block.name.startsWith('minecraft:') ? block.name.slice(10) : block.name;
}

function normalizedProperties(block) {
  const source = block?.properties;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const values = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === true) {
      values[key] = 'true';
    } else if (value === false) {
      values[key] = 'false';
    } else if (typeof value === 'string' || typeof value === 'number') {
      values[key] = String(value);
    }
  }
  return values;
}

function stateIndex(blockMetadata, properties) {
  const states = blockMetadata.states ?? [];
  if (states.length === 0) return 0;
  let index = 0;
  for (const state of states) {
    const values = state.type === 'bool' ? ['true', 'false'] : state.values?.map(String)
      ?? Array.from({ length: state.num_values ?? 1 }, (_, valueIndex) => String(valueIndex));
    const value = properties[state.name] ?? values[0];
    const valueIndex = values.indexOf(value);
    if (valueIndex < 0) return null;
    index = index * state.num_values + valueIndex;
  }
  return index;
}

function collisionShapes(block) {
  const name = normalizedName(block);
  const metadata = data.blocksByName[name];
  if (!metadata || !COLLISION) return null;
  const references = COLLISION.blocks[name];
  if (references === undefined) return [];
  const index = stateIndex(metadata, normalizedProperties(block));
  if (index === null) return null;
  const shapeRef = Array.isArray(references) ? (index < references.length ? references[index] : null) : references;
  if (shapeRef === null) return null;
  const shape = COLLISION.shapes[shapeRef];
  return Array.isArray(shape) ? shape : null;
}

function isBox(value) {
  return Array.isArray(value) && value.length === 6 && value.every(Number.isFinite);
}

function isSupportingShape(shape) {
  return isBox(shape) && shape[4] > shape[1] && shape[3] > shape[0] && shape[5] > shape[2];
}

export function standSurface(support) {
  const name = normalizedName(support);
  if (!name || isWaterCell(support) || isTraversalHazard(support)) return null;
  if (normalizedProperties(support).waterlogged === 'true') {
    const metadata = data.blocksByName[name];
    if (!metadata?.states?.some(state => state.name === 'waterlogged')) return null;
  }
  const shapes = collisionShapes(support);
  if (!shapes || shapes.length === 0) return null;
  const heights = shapes.filter(isSupportingShape).map(shape => shape[4]);
  if (heights.length === 0) return null;
  return Math.max(...heights);
}

export function isTraversalHazard(block) {
  const name = normalizedName(block);
  if (!name) return true;
  const metadata = data.blocksByName[name];
  if (!metadata) return true;
  if (HAZARDS.has(name) || name.endsWith('_concrete_powder')) return true;
  const properties = normalizedProperties(block);
  return false;
}

export function isWaterCell(block) {
  return WATER.has(normalizedName(block));
}

export function isBodyClear(block) {
  const name = normalizedName(block);
  if (!name || isTraversalHazard(block) || isWaterCell(block)) return false;
  if (!data.blocksByName[name]) return false;
  const shapes = collisionShapes(block);
  if (shapes === null) return false;
  return shapes.every(shape => !isBox(shape)
    || shape[0] >= 1 || shape[3] <= 0 || shape[2] >= 1 || shape[5] <= 0);
}
