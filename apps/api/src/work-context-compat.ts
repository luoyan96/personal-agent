/** Old strict desktop readers retain their rule/memory wire format. This is a
 * response projection only; live ACLs and the new source of truth stay shared. */
export function workContextProjection(value:unknown,modern:boolean,suggestions:boolean,labList=false):unknown{
  if(modern&&suggestions)return value
  const result=JSON.parse(JSON.stringify(value))
  const compatible=(r:any)=>(modern||r.kind!=='link'&&r.scope!=='personal')&&
    (suggestions||(!labList||r.scope==='lab')&&(!r.suggestion||r.suggestion.published))
  const projectRule=(value:any)=>{
    if(suggestions)return value
    const {suggestion:_suggestion,...rule}=value
    return rule
  }
  if(Array.isArray(result.data))result.data=result.data.filter(compatible).map(projectRule)
  else if(result.data&&typeof result.data==='object'){
    if(Array.isArray(result.data.records))result.data.records=result.data.records.filter(compatible).map(projectRule)
    else if('kind' in result.data)result.data=projectRule(result.data)
    if(!modern)delete result.data.personalRules
  }
  return result
}
