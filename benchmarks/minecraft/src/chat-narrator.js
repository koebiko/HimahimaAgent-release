const KIND_LABELS = Object.freeze({ discover: '搜寻', find: '搜寻', collect: '采集', craft: '制作',
  deploy: '放置', smelt: '冶炼', navigate: '移动', goto: '移动' });
const ITEM_LABELS = Object.freeze({ oak_log: '橡木原木', spruce_log: '云杉原木', birch_log: '白桦原木',
  jungle_log: '丛林原木', acacia_log: '金合欢原木', dark_oak_log: '深色橡木原木', mangrove_log: '红树原木',
  cherry_log: '樱花原木', pale_oak_log: '苍白橡木原木', oak_planks: '橡木木板', spruce_planks: '云杉木板',
  birch_planks: '白桦木板', crafting_table: '工作台', furnace: '熔炉', blast_furnace: '高炉', stick: '木棍',
  coal: '煤', charcoal: '木炭', iron_ingot: '铁锭', iron_pickaxe: '铁镐', stone_pickaxe: '石镐',
  wooden_pickaxe: '木镐', cobblestone: '圆石', cobbled_deepslate: '深板岩圆石', stone: '石头', dirt: '泥土' });
const STATUS_LABELS = Object.freeze({ success: '成功', blocked: '受阻', unknown: '待核对',
  cancelled: '已取消', partial: '部分完成' });
const OUTCOME_LABELS = Object.freeze({ completed: '完成', no_effect: '无效果', blocked: '受阻' });
const TERRAIN_LABELS = Object.freeze({ dirt_stair: '挖台阶', placed_footholds: '垫脚',
  cleared_leaves: '清树叶', alternate_approach: '换接近点', log_exposed: '原木已露出' });

const itemLabel = name => typeof name === 'string' ? (ITEM_LABELS[name] ?? name) : null;
const kindOf = methodId => {
  if (typeof methodId !== 'string') return null;
  const parts = methodId.split(':');
  return parts[0] === 'resource' ? parts[1] : parts[0];
};

function firstLeaf(tree) {
  if (!tree || typeof tree !== 'object') return null;
  if (typeof tree.kind === 'string') return tree;
  for (const child of Array.isArray(tree.children) ? tree.children : []) {
    const found = firstLeaf(child);
    if (found) return found;
  }
  return null;
}

function describeLeaf(leaf) {
  if (!leaf) return null;
  const action = KIND_LABELS[leaf.kind] ?? leaf.kind;
  const item = itemLabel(leaf.item) ?? itemLabel(Array.isArray(leaf.types) ? leaf.types[0] : null);
  const count = Number.isFinite(leaf.count) && leaf.count > 1 ? ` x${leaf.count}` : '';
  return `${action}${item ? ` ${item}` : ''}${count}`;
}

function describePosition(value) {
  if (Array.isArray(value) && value.length >= 3) return `${Math.round(value[0])},${Math.round(value[2])}`;
  if (value && Number.isFinite(value.x) && Number.isFinite(value.z)) return `${Math.round(value.x)},${Math.round(value.z)}`;
  return null;
}

/** Short spectator-facing line for one controller event, or null when the event is not worth announcing. */
export function narrateEvent(type, data = {}, { goalLabel = null } = {}) {
  switch (type) {
    case 'controller_started':
      return { text: `开始任务${goalLabel ? `：${itemLabel(String(goalLabel).replace(/^minecraft:/, ''))}` : ''}`, priority: 5 };
    case 'task_resolution': {
      if (data.status === 'ready' || data.status === 'success') {
        const leaf = describeLeaf(firstLeaf(data.tree));
        return leaf ? { text: `计划：${leaf}`, priority: 2 } : null;
      }
      return data.reason ? { text: `暂无路线：${data.reason}`, priority: 2 } : null;
    }
    case 'task_operation': {
      const action = KIND_LABELS[kindOf(data.intent?.methodId)] ?? '动作';
      const status = STATUS_LABELS[data.receipt?.status] ?? data.receipt?.status ?? null;
      const code = data.receipt?.error?.code ?? data.backendResult?.reason ?? null;
      return { text: `执行：${action}${status ? ` ${status}` : ''}${code ? ` (${code})` : ''}`, priority: 3 };
    }
    case 'operation_reconciled': {
      const outcome = OUTCOME_LABELS[data.outcome] ?? data.outcome ?? '未知';
      const item = itemLabel(data.kind === 'collect' ? data.item : null);
      const quantity = Number.isFinite(data.quantity) && data.quantity > 0 ? ` x${data.quantity}` : '';
      return { text: `核对：${outcome}${item ? ` ${item}` : ''}${quantity}`, priority: 4 };
    }
    case 'resource_recovery':
      return { text: `恢复：${data.failureReason ?? data.reason ?? data.status ?? 'unknown'}`, priority: 4 };
    case 'terrain_recovery':
      return { text: `地形：${data.recovered ? (TERRAIN_LABELS[data.method] ?? '已脱困')
        : (data.reason ?? '未脱困')}`, priority: 4 };
    case 'survival_recovery':
      return { text: `生存：${data.recovered ? '已脱险' : '未脱险'}${data.reason ? ` (${data.reason})` : ''}`, priority: 4 };
    case 'exploration_step': {
      const destination = describePosition(data.destination);
      return { text: `探索：前往 ${destination ?? '新区域'}${data.reason ? ` (${data.reason})` : ''}`, priority: 3 };
    }
    case 'decision_gate':
      return data.outcome === 'evaluate' ? { text: `请求模型：${data.kind ?? 'decision'}`, priority: 3 } : null;
    case 'task_decision':
      return { text: `模型决策：${data.kind ?? 'decision'}${data.status ? ` ${data.status}` : ''}`, priority: 4 };
    case 'controller_result':
      return { text: `结束：${data.status ?? 'unknown'}${data.reason ? ` (${data.reason})` : ''}`, priority: 5 };
    case 'controller_error':
      return { text: `错误：${data.code ?? 'unknown'}`, priority: 5 };
    default:
      return null;
  }
}

/**
 * Opt-in spectator narration. Keeps at most one pending line, prefers higher-priority
 * events, and never sends faster than the API's one-message-per-second chat limit.
 * Failures (busy, rate_limited, disconnected) are dropped: narration must not affect the run.
 */
export function createChatNarrator({ call, signal, enabled = false, minIntervalMs = 1100, maxChars = 100,
  goalLabel = null, startedAt = Date.now(), now = Date.now, record = () => {},
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  if (!enabled || typeof call !== 'function') return { observe() {}, close() {} };
  let pending = null, timer = null, sending = false, closed = false, lastSentAt = now() - minIntervalMs;

  const stop = () => { closed = true; pending = null; if (timer) { clearTimeoutFn(timer); timer = null; } };
  signal?.addEventListener('abort', stop, { once: true });

  const pump = () => {
    timer = null;
    if (closed || signal?.aborted || sending || !pending) return;
    const wait = lastSentAt + minIntervalMs - now();
    if (wait > 0) { timer = setTimeoutFn(pump, wait); timer.unref?.(); return; }
    const entry = pending;
    pending = null;
    sending = true;
    lastSentAt = now();
    Promise.resolve()
      .then(() => call('chat', { message: entry.text }, { timeoutMs: 2000, signal }))
      .then(() => record('chat_narration', { text: entry.text, sent: true }))
      .catch(error => record('chat_narration', { text: entry.text, sent: false, code: error?.code ?? 'chat_failed' }))
      .finally(() => { sending = false; if (!closed && pending) pump(); });
  };

  return {
    observe(type, data = {}) {
      if (closed || signal?.aborted) return;
      const message = narrateEvent(type, data, { goalLabel });
      if (!message) return;
      const elapsed = Math.max(0, Math.round((now() - startedAt) / 1000));
      const text = `[${elapsed}s] ${message.text}`.slice(0, maxChars);
      if (text.startsWith('/')) return;
      if (pending && (pending.priority > message.priority || pending.text === text)) return;
      pending = { text, priority: message.priority };
      if (!timer && !sending) pump();
    },
    close() { signal?.removeEventListener('abort', stop); stop(); },
  };
}
