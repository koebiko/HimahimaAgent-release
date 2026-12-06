import { deepFreeze } from '../protocol/schemas.js';
import { buildModelFacts } from '../bridge/model-facts.js';
import { decisionMessages } from '../decision/prompts/index.js';

const readable = value => String(value ?? '').replace(/(?:[a-zA-Z_.-]+:)*[a-f0-9]{24,}/g,'内部关联对象');
const equal = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const prune = value => {
  if(Array.isArray(value))return value.map(prune).filter(v=>v!==undefined);
  if(!value || typeof value!=='object')return value;
  return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined && v!==null && !(Array.isArray(v)&&!v.length)).map(([k,v])=>[k,prune(v)]));
};
function sourceRequirements(constraints,facilities) {
  return constraints?.map(s=>{const f=facilities.find(f=>f.bindingId===s.bindingId);return prune({facilityType:s.facilityType,position:f?.position,dimension:f?.dimension,
    requirement:s.sameFacility?'必须使用原指定设施':'可使用符合要求的设施',appliesDuring:s.scope==='run'?'本局':'本会话',
    ...(s.sameFacility && !f?.position?{detail:'原指定设施位置需要核实'}:{})});});
}
export function describeCondition(c,facilities=[]) {
  if(!c)return undefined;
  if(['all','any'].includes(c.kind))return {[c.kind==='all'?'allOf':'anyOf']:c.conditions.map(v=>describeCondition(v,facilities))};
  if(c.kind==='item')return {have:c.item,quantity:c.quantity};
  if(c.kind==='event')return prune({event:c.eventType,subject:readable(c.subject),quantity:c.quantity,
    during:({run:'本局',session:'本会话',world:'当前世界'})[c.scope],sourceRequirements:sourceRequirements(c.sourceConstraint?[c.sourceConstraint]:[],facilities)});
  if(c.kind==='location')return {dimension:c.dimension,location:readable(c.locationTag)};
}
export function buildModelView({context,modelFacts={},taskBrief,mode='task',capturedAt=0,optionTargets={},optionTitles={}}) {
  const facilities=modelFacts.facilities ?? [],options=[],bindings=[],names=new Set();
  for(const [index,c] of context.candidates.entries()) {
    const configured=optionTargets[c.id],base=configured?.option ?? optionTitles[c.id] ?? readable(c.summary).slice(0,80);
    let name=base || `方案${index+1}`;for(let suffix=2;names.has(name);suffix++)name=`${base} (${suffix})`;names.add(name);
    const type=configured?.type ?? (c.kind==='observation'?'observation':context.kind==='goal_reselect'?'scoring_goal':context.kind==='stage_plan'?'stage_route':'revise_route');
    const target={type,option:name,...(configured?.resource?{resource:configured.resource}:{})};
    bindings.push({option:name,candidateId:c.id,target});
    const p=c.proposal;
    options.push(prune({name,goalType:type,resource:configured?.resource,
      completion:describeCondition(p.completion,facilities),exitCondition:describeCondition(p.exitCondition,facilities),
      sourceRequirements:sourceRequirements([...new Map([...(context.constraints?.sourceConstraints ?? []),...p.sourceConstraints]
        .map(source=>[JSON.stringify(source),source])).values()],facilities),retainResources:p.retainResources,
      ...(c.goal?{score:c.goal.score ?? '分值尚未核实',progress:{local:c.goal.local==='completed'?'已完成':'尚未完成',
        server:({granted:'已授予',not_granted:'未授予'})[c.goal.server] ?? '尚未确认授予情况',
        competition:({scored:'已计分',not_scored:'未计分'})[c.goal.competition] ?? '尚未确认计分情况'},
        cost:readable(c.goal.costEstimate),uncertainty:readable(c.goal.uncertainty)}:{})}));
  }
  const shared={};
  for(const key of ['completion','sourceRequirements','retainResources','exitCondition']) {
    if(options.length && options[0][key]!==undefined && options.every(o=>equal(o[key],options[0][key]))) {
      shared[key]=options[0][key];options.forEach(o=>{delete o[key];});
    }
  }
  if(mode!=='competition' && context.kind!=='goal_reselect' && taskBrief
    && equal(shared.completion,describeCondition(context.completion,facilities)))delete shared.completion;
  const knownResources=context.resources.filter(r=>r.knowledge==='known' && !r.subject.startsWith('batch:'));
  const knownZeroResources=knownResources.filter(r=>r.availableQuantity===0 && r.inProcessQuantity===0
    && r.reservedQuantity===0).map(r=>r.subject).sort();
  const resources=knownResources.filter(r=>!knownZeroResources.includes(r.subject))
    .map(({subject,availableQuantity,inProcessQuantity,reservedQuantity})=>({subject,availableQuantity,inProcessQuantity,reservedQuantity}));
  const projection=context.projection?.exception;
  const macro=context.projection?.macro;
  const exception=prune({...modelFacts.exception,...(projection?{
    ...(!modelFacts.exception?.problem || projection.failure!=='unresolved_route'?{failure:readable(projection.failure)}:{}),
    neededChange:projection.forbiddenRetryConditions?.map(readable)}:{}),
  });
  const capabilities=[...new Set(context.candidates.flatMap(c=>c.requiredCapabilities))].map(name=>({
    'resource:navigate':'移动到指定的可达位置','resource:discover':'搜索指定资源或设施','resource:collect':'采集已核验来源的资源',
    'resource:craft':'按已支持配方制作物品','resource:smelt':'在指定设施冶炼物品','resource:deploy':'部署已支持设施'})[name] ?? readable(name));
  return {modelContext:prune({trigger:context.trigger,remainingSeconds:Math.max(0,Math.round(Math.min(context.budget.runDeadlineAt,context.budget.deadlineAt)-capturedAt)/1000),
    currentGoal:modelFacts.currentGoal,position:modelFacts.position,inventorySummary:modelFacts.inventorySummary,resources,
    ...(knownZeroResources.length?{knownZeroResources}:{}),
    observations:modelFacts.observations,events:modelFacts.events,processing:modelFacts.processing,capabilities,...(Object.keys(shared).length?{commonRequirements:shared}:{}),options,
    ...(Object.keys(exception).length?{exception}:{}),
    ...(macro?{switching:{cost:readable(macro.switchingCost),sharedResourceConflicts:macro.sharedResourceConflicts.map(readable)}}:{})}),bindings};
}
export function createModelRequest({context,modelData={},capturedAt=0,snapshot}) {
  const facts=buildModelFacts({snapshot,rawFacts:modelData.rawFacts,operations:modelData.operations,subjects:modelData.subjects,now:capturedAt});
  const built=buildModelView({context,modelFacts:{...facts,...(modelData.currentGoal?{currentGoal:modelData.currentGoal}:{})},taskBrief:modelData.taskBrief,
    mode:modelData.mode,capturedAt,optionTargets:modelData.optionTargets,optionTitles:modelData.optionTitles});
  const taskBrief=modelData.mode==='competition' ? modelData.taskBrief :
    `${modelData.taskBrief ?? '推进当前任务'}；任务要求：${JSON.stringify(describeCondition(context.completion,facts.facilities))}`;
  return deepFreeze({messages:decisionMessages({modelContext:built.modelContext,taskBrief,mode:modelData.mode,kind:context.kind,bindings:built.bindings}),bindings:built.bindings,capturedAt});
}
