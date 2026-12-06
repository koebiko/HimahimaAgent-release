import minecraftData from 'minecraft-data';

const data = minecraftData('1.21.11');
const earth = /^(?:dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium)$/;
const stone = /^(?:cobblestone|cobbled_deepslate|stone|deepslate|andesite|diorite|granite|tuff|netherrack|blackstone|stone_bricks)$/;
const wood = /(?:_logs?|_wood|_planks|_stem|_hyphae)$/;
const decorative = /(?:^(?:glass|terracotta|bricks|red_sandstone|sandstone|smooth_stone|calcite|dripstone_block|moss_block)$|_(?:stained_glass|wool|terracotta|concrete|bricks|sandstone)$|^polished_(?:andesite|diorite|granite|deepslate|blackstone|tuff)$)/;
const falling = /^(?:sand|red_sand|gravel|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/;
const excluded = /(?:ore$|copper|^raw_|obsidian|redstone|anvil|piston|(?:slab|stairs|fence)$|^(?:crafting_table|observer|dispenser|dropper|furnace|blast_furnace|smoker|purpur_pillar)$)/;

export function navigationMaterial(item) {
  const name = typeof item === 'string' ? item : item?.name;
  if (!name || excluded.test(name) || !data.itemsByName[name]) return null;
  const block = data.blocksByName[name];
  const shape = data.blockCollisionShapes.blocks[name];
  const [box, ...rest] = data.blockCollisionShapes.shapes[Array.isArray(shape)
    ? shape[block.defaultState - block.minStateId] : shape] ?? [];
  if (!box || rest.length || box.join(',') !== '0,0,0,1,1,1') return null;
  if (falling.test(name)) return 'falling';
  return earth.test(name) || stone.test(name) || wood.test(name) || decorative.test(name) ? 'stable' : null;
}

const priority = name => earth.test(name) ? 0 : stone.test(name) ? 1 : wood.test(name) ? 3 : 2;

export function navigationStock(inventory, usage, reservations = {}) {
  return Object.entries(inventory).flatMap(([name, count]) => {
    const type = navigationMaterial(name);
    const available = count - (name === 'cobblestone' ? 0 : reservations[name] ?? 0);
    return available > 0 && (type === 'stable' || type === 'falling' && usage === 'step')
      ? [{ name, count: available }] : [];
  }).sort((a, b) => priority(a.name) - priority(b.name) || a.name.localeCompare(b.name));
}

export function selectNavigationMaterial(inventory, usage, reservations) {
  return navigationStock(inventory, usage, reservations)[0]?.name;
}
