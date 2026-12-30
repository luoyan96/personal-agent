import type { TaskExecutionConfig, Contact } from '@research-agent-platform/contracts';
import type { TaskExecutionPreview } from '../../../../integrations/deepseek-harness/desktop/task-workspace';
import type { ContextEntry } from '../../../../integrations/deepseek-harness/desktop/work-memory';

type Catalog = {
  models?: { default?: {provider:string;model:string}; routableProviders?: string[]; groups?: {id:string;models:{id:string;name:string;description?:string}[]}[] };
  plugins?: {
    entries?: {moduleName:string;enabled:boolean;fiberPhase:string}[];
    agentPresets?: {entries?: {moduleName:string;enabled?:boolean;fiberPhase?:string}[]}[];
  };
};

function capabilityTerms(value:string){
  const words=value.normalize('NFKC').toLowerCase().match(/[a-z][a-z0-9-]{3,}|\p{Script=Han}+/gu)??[];
  return new Set(words.flatMap(word=>{
    if(!/^\p{Script=Han}/u.test(word))return [word];
    const chars=Array.from(word);
    return chars.slice(1).map((char,index)=>`${chars[index]}${char}`);
  }));
}

function rankedCapabilities<T>(choices:T[], goal:string, describe:(choice:T)=>string){
  const goalTerms=capabilityTerms(goal);
  const shaped=choices.map(choice=>({choice,terms:capabilityTerms(describe(choice))}));
  return shaped.map(({choice,terms})=>({choice,score:[...terms].reduce((score,term)=>{
    if(!goalTerms.has(term))return score;
    return score+1/shaped.filter(candidate=>candidate.terms.has(term)).length;
  },0)})).filter(({score})=>score>=2).sort((a,b)=>b.score-a.score).map(({choice})=>choice);
}

export function taskExecutionConfiguration(
  input:TaskExecutionConfig, goal:string, account:{model:string;provider:string;enabled:boolean;fingerprint:string},
  agents:Contact[], plugins:{name:string;description:string;version:string;content:string}[],
  catalog:Catalog, assignedAgentId?:string,
) {
  const available=catalog.models;
  const modelChoices=account.enabled?(available?.groups??[]).flatMap(group=>
    (group.id==='acceptcat'||group.id==='deepseek-official'&&account.provider==='deepseek')&&available?.routableProviders?.includes(group.id)
      ? group.models.map(model=>({value:`${group.id}:${model.id}`,label:model.name,description:model.description??'',provider:group.id,model:model.id})) : []):[];
  const preferred=available?.default;
  const model=input.modelId?modelChoices.find(option=>option.value===input.modelId):
    rankedCapabilities(modelChoices,goal,option=>option.description)[0]??
    modelChoices.find(option=>option.provider===preferred?.provider&&option.model===preferred.model)??
    modelChoices.find(option=>option.model===account.model)??modelChoices[0];
  if(input.modelId&&!model)throw Error('所选模型不在当前账号可用的工作台模型中。');
  const agentId=input.agentId??assignedAgentId??rankedCapabilities(agents,goal,option=>option.profile.capabilityDescription)[0]?.id;
  const agent=agents.find(candidate=>candidate.id===agentId);
  if(agentId&&!agent)throw Error('所选专员已不可用，请重新选择。');
  const pluginIds=input.pluginIds??rankedCapabilities(plugins,goal,option=>option.description).slice(0,2).map(plugin=>plugin.name);
  const chosen=pluginIds.flatMap(id=>plugins.filter(plugin=>plugin.name===id));
  if(chosen.length!==pluginIds.length)throw Error('所选方法插件已不可用，请重新选择。');
  const multiAgentAvailable=[...(catalog.plugins?.entries??[]),...(catalog.plugins?.agentPresets??[]).flatMap(group=>group.entries??[])]
    .some(plugin=>plugin.enabled&&/^(?:@deepseek-ai\/dsh-)?agent-team$/u.test(plugin.moduleName)&&
      !['failed','error','disposed','inactive'].includes(plugin.fiberPhase??''));
  if(input.mode==='multi_agent'&&!multiAgentAvailable)throw Error('工作台未启用可用的多智能体团队插件。');
  const configurationOptions:TaskExecutionPreview['configurationOptions']={
    models:modelChoices.map(({value,label})=>({value,label})),
    agents:agents.map(agent=>({value:agent.id,label:agent.displayName})),
    plugins:plugins.map(plugin=>({value:plugin.name,label:plugin.name})),
    multiAgentAvailable,
    ...(!modelChoices.length?{unavailable:'工作台没有当前账号可使用的模型，请检查模型设置并重新连接。'}:{}),
  };
  const config:TaskExecutionConfig={...(model?{modelId:model.value}:{}),...(agent?{agentId:agent.id}:{}),pluginIds,mode:input.mode??'autonomous'};
  const entries:ContextEntry[]=[
    {id:'execution-model',version:account.fingerprint,kind:'link',title:'模型配置',content:JSON.stringify({modelId:config.modelId})},
    ...(agent?[{id:agent.id,version:agent.profile.version,kind:'task' as const,title:`执行专员 · ${agent.displayName}`,content:JSON.stringify({intro:agent.profile.introduction,capabilities:agent.profile.capabilityDescription,style:agent.profile.personality})}]:[]),
    ...chosen.map(plugin=>({id:plugin.name,version:plugin.version,kind:'skill' as const,title:plugin.name,content:plugin.content})),
  ];
  return {config,configurationOptions,entries,agentId:agent?.id,
    modelSelection:model?{provider:model.provider,model:model.model}:undefined};
}
