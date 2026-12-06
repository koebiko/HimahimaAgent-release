export const DECISION_PROMPT_VERSION = 'task-engine-decisions/2';
export const REASON_CODES = Object.freeze(['need_resources','source_unreachable','local_search_exhausted','route_alternative',
  'better_score_opportunity','needs_observation','insufficient_information','no_feasible_goal','time_exhausted']);
const responsibilities={stage_plan:'选择下一阶段路线，考虑资源、设施、加工进度和方案投入。',
  exception_replan:'根据实际失败经过调整受影响路线，保留已有进度。候选能力均已由程序核验可用。',
  goal_reselect:'根据分值、授予条件、已投入资源和剩余时间选择下一项成就目标。'};

export function decisionMessages({modelContext={},taskBrief,mode='task',kind='stage_plan',bindings=[]}={}) {
  const actions=['set_goal','blocked',...(bindings.some(b=>b.target.type==='observation')?['observe']:[]),...(kind==='goal_reselect'?['end']:[])];
  const first=bindings.find(b=>b.target.type!=='observation') ?? bindings[0];
  const target=first?{...first.target,option:'示例选项'}:{type:'stage_route',option:'示例选项'};
  const example={decision:target.type==='observation'?'observe':'set_goal',target,
    reasonCode:kind==='goal_reselect'?'better_score_opportunity':kind==='exception_replan'?'source_unreachable':'route_alternative'};
  const system=['你是 Minecraft 机器人的任务规划者。',mode==='competition'?'比赛目标：在剩余时间内尽可能获得成就分数。':`当前任务：${taskBrief ?? '推进上下文中给出的目标。'}`,
    responsibilities[kind],'根据已确认事实和可用能力，从 options 中选择下一步目标。',
    'availableQuantity 已扣除当前视角下其他任务占用，不再减 reservedQuantity；inProcessQuantity 是在制量；knownZeroResources 中的物品已确认可用、在制和预留数量均为零。',
    '省略字段表示本次未提供该信息。',
    `返回 JSON：decision 为 ${actions.join('|')}；target 复制所选方案的 goalType 为 type、name 为 option，存在 resource 时一并返回。blocked/end 的 target 为 null。`,
    `reasonCode 为 ${REASON_CODES.join('|')}。`,
    `输出格式示例（“示例选项”是占位名称，实际使用 options 中的名称）：${JSON.stringify(example)}`].filter(Boolean).join('\n');
  return [{role:'system',content:system},{role:'user',content:JSON.stringify(modelContext)}];
}
