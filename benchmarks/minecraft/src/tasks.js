import fs from 'node:fs';

export const TASKS = JSON.parse(fs.readFileSync(new URL('../tasks/catalog.json', import.meta.url), 'utf8'));

export function getTask(id) {
  const task = TASKS.find(entry => entry.id === id);
  if (!task) throw new Error(`unknown_task:${id}`);
  return structuredClone(task);
}
