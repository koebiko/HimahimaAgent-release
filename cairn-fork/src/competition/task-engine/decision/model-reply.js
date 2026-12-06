import { PROTOCOL_VERSION, ProtocolError, validateDecisionForContext } from '../protocol/index.js';
import { REASON_CODES } from './prompts/index.js';

function strictJson(raw) {
  if(typeof raw!=='string' || raw.length>65536)throw new ProtocolError('invalid_wire_value');
  let i=0;
  const ws=()=>{while(i<raw.length && /\s/.test(raw[i]))i++;};
  const string=()=>{const start=i++;while(i<raw.length){if(raw[i]==='\\'){i+=2;continue;}if(raw[i++]==='"')return JSON.parse(raw.slice(start,i));}throw new Error('string');};
  const value=()=>{
    ws();if(raw[i]==='"')return string();
    if(raw[i]==='{') {
      i++;ws();const result={},keys=new Set();if(raw[i]==='}'){i++;return result;}
      while(i<raw.length){ws();if(raw[i]!=='"')throw new Error('key');const key=string();if(keys.has(key))throw new Error('duplicate');keys.add(key);
        ws();if(raw[i++]!==':')throw new Error('colon');Object.defineProperty(result,key,{value:value(),enumerable:true});ws();const sep=raw[i++];if(sep==='}')return result;if(sep!==',')throw new Error('object');}
    } else if(raw[i]==='[') {
      i++;ws();const list=[];if(raw[i]===']'){i++;return list;}while(i<raw.length){list.push(value());ws();const sep=raw[i++];if(sep===']')return list;if(sep!==',')throw new Error('array');}
    } else {const m=/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(raw.slice(i));if(m){i+=m[0].length;return JSON.parse(m[0]);}}
    throw new Error('value');
  };
  try{const result=value();ws();if(i!==raw.length)throw new Error('trailing');return result;}catch{throw new ProtocolError('invalid_wire_value');}
}
export function parseModelReply(raw,{context,bindings}) {
  const reply=strictJson(raw);
  if(!reply || Array.isArray(reply) || Object.keys(reply).sort().join(',')!=='decision,reasonCode,target'
    || !['set_goal','observe','blocked','end'].includes(reply.decision) || !REASON_CODES.includes(reply.reasonCode))throw new ProtocolError('invalid_schema');
  let binding;
  if(['set_goal','observe'].includes(reply.decision)) {
    if(!reply.target || typeof reply.target!=='object' || Array.isArray(reply.target))throw new ProtocolError('invalid_candidate');
    binding=bindings.find(b=>b.option===reply.target.option);
    if(!binding || Object.keys(reply.target).sort().join(',')!==Object.keys(binding.target).sort().join(',')
      || Object.entries(binding.target).some(([k,v])=>reply.target[k]!==v))throw new ProtocolError('invalid_candidate');
    if((reply.decision==='observe')!==(binding.target.type==='observation'))throw new ProtocolError('invalid_candidate');
  } else if(reply.target!==null)throw new ProtocolError('invalid_candidate');
  return validateDecisionForContext({schemaVersion:PROTOCOL_VERSION,id:`decision:${context.id}`,contextId:context.id,kind:context.kind,
    promptVersion:context.promptVersion,planRevision:context.planRevision,factRevision:context.factRevision,eventSequence:context.eventSequence,
    problemFingerprint:context.problemFingerprint,action:reply.decision==='set_goal'?'select':reply.decision,candidateId:binding?.candidateId ?? null,reason:reply.reasonCode},context);
}
