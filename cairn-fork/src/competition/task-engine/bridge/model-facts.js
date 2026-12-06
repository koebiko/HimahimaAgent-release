const copy = value => structuredClone(value);
const point = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const item = value => typeof value === 'string' && /^(?:minecraft:)?[a-z0-9_]+$/.test(value);
const sameItem = (a,b) => a?.replace(/^minecraft:/,'') === b?.replace(/^minecraft:/,'');

// IDs join public observations and operations here; they are never model facts.
export function buildModelFacts({snapshot,rawFacts={},operations=[],subjects,now=Date.now()}={}) {
  const relevant = name => !subjects || subjects.some(s=>sameItem(s,name));
  const result={}, pos=rawFacts.position, observations=rawFacts.observations ?? [];
  if(pos && [pos.x,pos.y,pos.z].every(Number.isFinite)) result.position={dimension:pos.dimension,coordinates:[pos.x,pos.y,pos.z]};
  const inv=observations.findLast(o=>o.query==='inventory');
  const inventory=rawFacts.inventoryObservations?.findLast(o=>o.eventId===inv?.eventId);
  if(inv?.outcome==='known' && inventory && rawFacts.inventory!==null && Object.keys(inventory.counts ?? {}).length===0) {
    result.inventorySummary='背包为空（完整库存观察）';
  }
  const latest=new Map();
  for(const o of observations) {
    if(o.query!=='find_blocks')continue;
    const types=o.types ?? o.queryKey?.split(':')[1]?.split(',') ?? [];
    if(types.some(relevant))latest.set(JSON.stringify([types,o.origin,o.radius ?? o.queryKey?.split(':')[2]]),{o,types});
  }
  const searches=[];
  for(const {o,types} of latest.values()) {
    const radius=o.radius ?? Number(o.queryKey?.split(':')[2]);
    const search={type:'resource_search',subjects:types,...(o.origin?.pos ? {origin:copy(o.origin.pos)}:{}),...(Number.isFinite(radius)?{radius}:{})};
    if(o.outcome!=='known') search.result=`查询未取得可靠结果：${o.reason ?? '查询失败'}`;
    else {
      const sources=(rawFacts.knownSources ?? []).filter(s=>s.sourceEventId===o.eventId && relevant(s.item ?? s.block));
      search.found=sources.map(s=>({subject:s.block ?? s.item,position:copy(s.pos),...(s.status==='exhausted'?{condition:'来源已耗尽或改变'}:{})}));
      if(o.total!==null && o.total!==undefined)search.reportedTotal=o.total;
      search.coverage=o.truncated?'结果被截断':o.completeCoverage===true?'已确认完整覆盖':'查询已完成，未确认完整覆盖';
      if(!sources.length)search.result='本次查询未发现可用来源';
    }
    searches.push(search);
  }
  // Merge overlapping spheres for the same subject set. Keep each queried
  // region so the model never mistakes their union for complete coverage.
  const overlaps=(a,b)=>{
    if(!a.origin || !b.origin || !Number.isFinite(a.radius) || !Number.isFinite(b.radius))return false;
    const distance=Math.hypot(...a.origin.map((v,i)=>v-b.origin[i]));
    return distance<=a.radius+b.radius;
  };
  const enclose=(a,b)=>{
    const delta=b.origin.map((value,index)=>value-a.origin[index]);
    const distance=Math.hypot(...delta);
    if(a.radius>=distance+b.radius)return a;
    if(b.radius>=distance+a.radius)return b;
    const radius=(distance+a.radius+b.radius)/2;
    return {origin:a.origin.map((value,index)=>value+delta[index]*(radius-a.radius)/distance),radius};
  };
  const merged=[];
  for(const search of searches) {
    const prior=merged.find(entry=>JSON.stringify([...entry.subjects].sort())===JSON.stringify([...search.subjects].sort())
      && overlaps(entry,search));
    if(!prior) { merged.push({...search}); continue; }
    if(prior.origin && search.origin)Object.assign(prior,enclose(prior,search));
    prior.found=[...new Map([...(prior.found??[]),...(search.found??[])].map(source=>[JSON.stringify(source),source])).values()];
    if(prior.reportedTotal!==undefined || search.reportedTotal!==undefined)prior.reportedTotal=Math.max(prior.reportedTotal??0,search.reportedTotal??0);
    if(prior.coverage==='结果被截断' || search.coverage==='结果被截断')prior.coverage='结果被截断';
    else if(prior.coverage!=='已确认完整覆盖' || search.coverage!=='已确认完整覆盖')prior.coverage='查询已完成，未确认完整覆盖';
    if(search.result?.startsWith('查询未取得'))prior.result=search.result;
    if(prior.result==='本次查询未发现可用来源' && prior.found.length)delete prior.result;
  }
  searches.splice(0,searches.length,...merged);
  if(searches.length)result.observations=searches;
  const events=[],seen=new Set(),successfulDiscoveries=[];
  for(const op of operations) {
    const {leaf,receipt}=op;
    if(!leaf || !receipt || leaf.item && !relevant(leaf.item))continue;
    if(leaf.kind==='discover' && receipt.status==='success') {
      const types=(leaf.types ?? []).filter(relevant), origin=leaf.origin?.pos ?? leaf.origin;
      if(types.length)successfulDiscoveries.push({subjects:types,...(point(origin)?{origin:copy(origin)}:{}),
        ...(Number.isFinite(leaf.radius)?{radius:leaf.radius}:{})});
      continue;
    }
    const key=receipt.operationId ?? receipt.id;
    if(key && seen.has(key))continue;seen.add(key);
    const event={type:leaf.kind,...(item(leaf.item)?{subject:leaf.item}:{}),
      ...(point(leaf.source?.pos ?? leaf.pos)?{position:copy(leaf.source?.pos ?? leaf.pos)}:{}),
      result:({success:'已完成',partial:'部分完成',failed:'失败',unknown:'执行效果尚待核实',cancelled:'已取消',unsupported:'当前无法执行'})[receipt.status] ?? '执行结果尚待核实'};
    if(receipt.error)event.reason=receipt.error.code;
    if(receipt.status==='success' && Number.isSafeInteger(leaf.outputCount ?? leaf.count))event.quantity=leaf.outputCount ?? leaf.count;
    if(leaf.facility?.type)event.facility={type:leaf.facility.type,...(point(leaf.facility.pos)?{position:copy(leaf.facility.pos)}:{})};
    events.push(event);
  }
  for(const discovery of successfulDiscoveries) {
    const target=searches.find(search=>JSON.stringify([...search.subjects].sort())===JSON.stringify([...discovery.subjects].sort())
      && (!discovery.origin || overlaps(search,discovery)));
    if(target) {
      target.discovered=true;
      if(target.origin && discovery.origin && Number.isFinite(target.radius) && Number.isFinite(discovery.radius))
        Object.assign(target,enclose(target,discovery));
    }
    else searches.push({type:'resource_search',subjects:discovery.subjects,...(discovery.origin?{origin:discovery.origin}:{}),
      ...(discovery.radius?{radius:discovery.radius}:{}),result:'查询已完成，未确认完整覆盖',discovered:true});
  }
  for(const e of rawFacts.events ?? []) {
    const subject=e.item ?? e.subject;if(!item(subject) || !relevant(subject))continue;
    const key=e.id ?? JSON.stringify([e.kind,subject,e.count,e.evidence]);if(seen.has(key))continue;seen.add(key);
    events.push({type:e.kind ?? e.eventType,subject,quantity:e.count ?? e.quantity});
  }
  const grouped=[];
  for(const event of events) {
    if(!['失败','部分完成','执行效果尚待核实'].includes(event.result)) { grouped.push(event);continue; }
    const prior=grouped.at(-1);
    const {occurrences,...previous}=prior ?? {};
    if(prior && JSON.stringify(previous)===JSON.stringify(event))prior.occurrences=(occurrences ?? 1)+1;
    else grouped.push(event);
  }
  const failures=grouped.filter(e=>['失败','部分完成','执行效果尚待核实'].includes(e.result));
  const completed=grouped.filter(e=>!failures.includes(e));
  if(completed.length)result.events=completed;
  const gaps=(rawFacts.unknownQueries ?? []).filter(q=>['inventory','status_position'].includes(q.query));
  if(failures.length || gaps.length)result.exception={...(failures.length?{problem:failures.at(-1),
    ...(failures.length>1?{attempted:failures.slice(0,-1)}:{})}:{}),
    ...(gaps.length?{missingInformation:gaps.map(q=>({query:q.query,reason:q.reason}))}:{})};
  result.facilities=(snapshot?.ledger?.facts ?? []).filter(f=>f.kind==='facility' && f.knowledge==='known' && (f.expiresAt===null || now<f.expiresAt))
    .map(f=>({bindingId:f.facilityBindingId,type:f.subject,position:f.location?.coordinates,dimension:f.location?.dimension}));
  const processing=(snapshot?.ledger?.facts ?? []).filter(f=>f.kind==='in_process' && relevant(f.subject)
    && f.knowledge==='known' && (f.expiresAt===null || now<f.expiresAt)).map(f=>({subject:f.subject,quantity:f.quantity,
      ...(f.location?{position:copy(f.location.coordinates),dimension:f.location.dimension}:{})}));
  if(processing.length)result.processing=processing;
  return result;
}
