import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import {AssistantStickerExtension,assistantReplyText,assistantStickerFallback,isTemporaryPreferenceRequest,OpenImResearchPointer,PersonalWorkTask,personalStickerInputPrefix} from '@research-agent-platform/contracts';

async function load(file,imports={},window={}){
 const source=await readFile(new URL(file,import.meta.url),'utf8'),module={exports:{}};
 const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
 vm.runInNewContext(code,{module,exports:module.exports,Map,Promise,JSON,window,require:name=>{
  if(name in imports)return imports[name];throw Error('Unexpected import '+name);
 }});
 return module.exports;
}
const {createProjectNoticeReader,isProjectNoticeCandidate}=await load('../src/research/project-message-notice.ts');
const taskNotice=await load('../src/research/task-notice.ts',{'./workspace-labels':await load('../src/research/workspace-labels.ts')});
const agentProgressState=await load('../src/research/agent-progress-state.ts');
const workbenchJobStatus=await load('../src/research/workbench-job-status.ts');
const deliveryReferences=await load('../src/research/delivery-references.ts');
const {agentFileReadCoverage}=await load('../src/research/AgentFileReadSummary.tsx',{'react/jsx-runtime':{}});
const fact={id:'decision',conversationId:'personal',sequence:5,senderContactId:'coordinator',origin:'service',text:'本轮实验数量具体是多少？',turnId:null,resources:[],actionIds:[],mentions:[]};
const reply={messageId:'owner-request',sequence:1,senderContactId:'owner',text:'持续跟进这次研究',withdrawn:false};
const notice={projectId:'project',taskId:'work',kind:'decision'};
const nodes=tree=>Array.isArray(tree)?tree.flatMap(nodes):!tree||typeof tree!=='object'?[]:[tree,...nodes(tree.props?.children)];
const visibleNodes=tree=>Array.isArray(tree)?tree.flatMap(visibleNodes):!tree||typeof tree!=='object'?[]:[
 tree,...visibleNodes(tree.type==='details'&&!tree.props.open ? tree.props.children[0] : tree.props.children),
];
const jsx=(type,props)=>typeof type==='function'?type(props):({type,props});
const jsxRuntime={jsx,jsxs:jsx,Fragment:'Fragment'};
const deliverySummary=await load('../src/research/DeliverySummary.tsx',{'react/jsx-runtime':jsxRuntime,'./delivery-summary.scss':{}});
const deliveryReferencesUi=await load('../src/research/DeliveryReferences.tsx',{'react/jsx-runtime':jsxRuntime,'./DeliverySummary':deliverySummary});

test('only coordinator service replies with a real source quote request project metadata',()=>{
 assert.equal(isProjectNoticeCandidate(fact,reply,true),true);
 for(const value of [{...fact,origin:'human'},{...fact,origin:'model'},{...fact,turnId:'actual-turn'},{...fact,resources:[{kind:'task'}]},{...fact,senderContactId:null}])assert.equal(isProjectNoticeCandidate(value,reply,true),false);
 assert.equal(isProjectNoticeCandidate(fact,reply,false),false);
 assert.equal(isProjectNoticeCandidate(fact,null,true),false);
 assert.equal(isProjectNoticeCandidate(fact,{...reply,withdrawn:true},true),true);
});

test('history and workspace rerenders share a single request and cache negative results',async()=>{
 let count=0;
 const read=createProjectNoticeReader(async(_conversation,id)=>{count++;return id==='decision'?notice:null;});
 const values=await Promise.all(Array.from({length:8},()=>read(1,'personal','decision')));
 assert.equal(count,1);assert.ok(values.every(value=>value===notice));
 await read(1,'personal','ordinary');await read(1,'personal','ordinary');assert.equal(count,2);
 await read(1,'personal','decision');assert.equal(count,2);
 await read(2,'personal','decision');assert.equal(count,3);
});

test('a whole page of eligible legacy history performs only one capability404',async()=>{
 let count=0;
 const read=createProjectNoticeReader(async()=>{count++;throw Object.assign(Error('old server'),{status:404});});
 const values=await Promise.all(Array.from({length:20},(_,i)=>read(1,'personal','message-'+i)));
 assert.ok(values.every(value=>value===null));assert.equal(count,1);
 await read(1,'personal','more-history');assert.equal(count,1);
 await read(2,'personal','different-account');assert.equal(count,2);
});

async function renderMessage(projectNotice,messageFact=fact,turn,previousMessage,{replyTo=reply,kind='personal',sessionOnly=false,stoppedInTimeline=false,extension,withdrawn=false,sendID='sdk-coordinator',handoff,pending=false,readError}={}){
 const jsx=(type,props)=>({type,props}),queries=[],locations=[],readable=[],registered=[],completed=[];
 const mapping={imConversationID:'im',researchConversationId:'personal',peerUserID:'sdk-coordinator',kind};
 const store={generation:1,contacts:[{contact:{id:'coordinator',profile:{role:'coordinator'}}}],mappings:[mapping]};
 if(sessionOnly)Object.assign(store,{session:{coordinator:mapping,user:{userID:'sdk-owner'}},contacts:[],mappings:[]});
 const pointer={type:'research_message',bridgeVersion:'1.0.0',conversationId:messageFact.conversationId,messageId:messageFact.id,sequence:messageFact.sequence};
 const imports={
  react:{useContext:()=>({messageIds:new Set(),handoff}),useEffect(effect){effect();},useState:()=>[undefined,()=>{}]},
  'react/jsx-runtime':{jsx,jsxs:jsx,Fragment:'Fragment'},
  antd:{Alert:'Alert',Button:'Button'},
  clsx:(...classNames)=>classNames.filter(Boolean).join(' '),
  '@research-agent-platform/contracts':{AssistantStickerExtension,assistantStickerFallback,isTemporaryPreferenceRequest,OpenImResearchPointer},
  './api':{researchApi:async()=>({data:projectNotice}),supportsTranscriptSync:()=>true},
  './ChatSourceQuote':{ChatSourceQuote:'ChatSourceQuote'},
  './useResearchRead':{useResearchRead(_read,identity,enabled,options){
   queries.push({identity,enabled,options});
   const messageRead=identity===`im:${pointer.conversationId}:${pointer.messageId}:${pointer.sequence}`;
   return {data:identity.startsWith('project-message:')?projectNotice:messageRead&&!pending?{fact:messageFact,details:{replyTo,withdrawn}}:turn&&identity===`im:${turn.id}`?{data:turn}:undefined,error:messageRead?readError:undefined,refresh(){},invalidate(){}};
  }},
  './store':{useResearchStore:selector=>selector(store)},
  '@/store':{useConversationStore:selector=>selector({currentConversation:{conversationID:'im'}})},
  './agent-progress':{AgentProgressHistory:'History',acknowledgeAgentReply(){},completeAgentMessageHandoff:(...args)=>completed.push(args),useTrackedReply:()=>stoppedInTimeline?{}:undefined,registerAgentProgress:(_generation,_imID,value)=>registered.push(value)},
  './agent-progress-state':agentProgressState,
  './task-notice':taskNotice,
  './project-message-notice':{createProjectNoticeReader,isProjectNoticeCandidate},
  './chat-message-read':{},'./useChatRecordChanges':{useChatRecordChanges(){}},'./chat-transcript-sync':{watchTranscriptMessage(){}},
  './chat-timeline':{researchPointer:message=>message.pointer,timelineScope:(generation,imId)=>`${generation}:${imId}`,locateMessage:(scope,locator)=>locations.push({scope,locator})},
  '@/pages/chat/queryChat/MessageItem/message-item.module.scss':{__esModule:true,default:{bubble:'bubble'}},
  './AgentFileReadSummary':{AgentFileReadSummary:'AgentFileReadSummary',agentFileReadCoverage},
  './PersonalReceiptCard':{PersonalReceiptCard:'PersonalReceiptCard',WorkTaskReceipt:'WorkTaskReceipt'},
  './ChatProjectDelivery':{ChatProjectDelivery:'ChatProjectDelivery'},
  './DeliveryReferences':{DeliveryReferences:'DeliveryReferences'},
  './delivery-references':deliveryReferences,
  './chat-reply':{
   isCoordinatorChatContact: (id,state) => state.contacts.some(({contact})=>contact.id===id),
   canonicalChatText: (message,coordinator) => message.origin==='model'&&coordinator?assistantReplyText(message.text):message.text,
   coordinatorChatText: text => text,
  },
  './SafeMessageMarkdown':{__esModule:true,default:'SafeMessageMarkdown'},
  './ChatSticker':{__esModule:true,default:'ChatSticker',getChatSticker:id=>id==='wave'?{id}:undefined,getPersonalStickerId:text=>text===`${personalStickerInputPrefix}挥手打招呼`?'wave':undefined},
 };
 for(const name of ['./GroupNoticeCard','./ResearchActionCard','./ResearchTaskCard','./ResearchTurnStatus','./CreatedAgentChatButton','./ContinueAgentFileReadingButton','./ResearchReadSummary','./GroupMessageStatuses'])imports[name]={[name.slice(2)]:name.slice(2)};
 const component=(await load('../src/research/ResearchMessageRender.tsx',imports)).default;
 return {tree:component({message:{clientMsgID:'sdk-decision',contentType:110,sendID,customElem:{data:JSON.stringify(pointer),extension}},previousMessage,onReadableText:text=>readable.push(text)}),queries,locations,readable,registered,completed};
}

test('private input stays visible after its SDK pointer arrives while the authorized detail is pending',async()=>{
 const input={...fact,id:'input',origin:'human',text:'请总结当前计划'};
 const handoff={generation:1,imID:'im',conversationId:'personal',inputs:new Map([[input.id,{receipt:{message:input}}]]),replies:new Map()};
 const options={sessionOnly:true,sendID:'sdk-owner',handoff,replyTo:null};
 const waiting=await renderMessage(null,input,undefined,undefined,{...options,pending:true});
 assert.deepEqual(nodes(waiting.tree).filter(node=>node.type==='SafeMessageMarkdown').map(node=>node.props.text),[input.text]);
 assert.deepEqual(waiting.readable,['']);
 assert.deepEqual(waiting.completed,[]);
 const loaded=await renderMessage(null,input,undefined,undefined,options);
 assert.deepEqual(loaded.readable,[input.text]);
 assert.deepEqual(loaded.completed,[[1,'im','personal',input.id]]);
 const wrongSequence={...handoff,inputs:new Map([[input.id,{receipt:{message:{...input,sequence:2}}}]])};
 for(const bad of [{...options,handoff:wrongSequence},{...options,handoff:{...handoff,generation:2}},{...options,sendID:'sdk-other'}]){
  const unmatched=await renderMessage(null,input,undefined,undefined,{...bad,pending:true});
  assert.ok(!nodes(unmatched.tree).some(node=>node.type==='SafeMessageMarkdown'));
 }
});

test('final live text bridges its exact SDK pointer and disappears on authorization failure',async()=>{
 const longReply={...fact,id:'final',origin:'model',text:'正式正文'.repeat(400)};
 const handoff={generation:1,imID:'im',conversationId:'personal',inputs:new Map(),replies:new Map([[longReply.id,{progress:{text:longReply.text}}]])};
 const options={sessionOnly:true,handoff,replyTo:null};
 const waiting=await renderMessage(null,longReply,undefined,undefined,{...options,pending:true});
 assert.deepEqual(nodes(waiting.tree).filter(node=>node.type==='SafeMessageMarkdown').map(node=>node.props.text),[longReply.text]);
 assert.deepEqual(waiting.readable,['']);
 const denied=await renderMessage(null,longReply,undefined,undefined,{...options,pending:true,readError:'权限已变化'});
 assert.ok(!nodes(denied.tree).some(node=>node.type==='SafeMessageMarkdown'));
 assert.ok(nodes(denied.tree).some(node=>node.type==='Alert'&&node.props.description==='权限已变化'));
 assert.deepEqual(denied.completed,[[1,'im','personal',longReply.id]]);
});

test('direct-chat input registers active progress, while historical failures retain details and retry',async()=>{
 const outgoing={...fact,origin:'human',senderContactId:'owner',turnId:'turn'};
 for(const status of ['queued','running','failed']) {
  const turn={id:'turn',status,agentContactId:'coordinator',conversationId:fact.conversationId};
  const {tree,registered}=await renderMessage(null,outgoing,turn,undefined,{replyTo:null});
  const details=nodes(tree).find(node=>node.type==='ResearchTurnStatus');
  if(status==='failed') {
   assert.equal(details.props.turn,turn);
   assert.equal(typeof details.props.onRetried,'function');
   assert.deepEqual(registered,[]);
  } else {
   assert.equal(details,undefined);
   assert.deepEqual(registered,[turn]);
  }
 }
 const turn={id:'turn',status:'cancelled',agentContactId:'coordinator',conversationId:fact.conversationId};
 const {tree}=await renderMessage(null,outgoing,turn,undefined,{replyTo:null,stoppedInTimeline:true});
 assert.equal(nodes(tree).some(node=>node.type==='ResearchTurnStatus'),false);
});

test('private chat hides attachment diagnostics while retaining actual reading actions',async()=>{
 const file={messageId:'attachment',filename:'synthetic.md',pageCount:1,characterCount:36};
 const input={...fact,id:file.messageId,origin:'human',senderContactId:'owner',text:'读一下这份材料',turnId:'turn',files:[file]};
 const output={...fact,id:'file-answer',origin:'model',text:'这是这份材料的要点。',turnId:'turn'};
 const fileRead={...file,partial:false,ranges:[{pageNumber:1,start:0,end:36}]};
 const complete={id:'turn',conversationId:fact.conversationId,inputMessageId:input.id,outputMessageId:output.id,status:'succeeded',fileRead};
 const partial={...complete,fileRead:{...fileRead,partial:true,ranges:[{pageNumber:1,start:0,end:16}]}};
 const failed={...complete,status:'failed',outputMessageId:null};
 for(const [message,turn,canContinue] of [
  [input,undefined,false], [input,complete,false], [output,complete,false],
  [output,partial,true], [input,failed,true],
 ]){
  const {tree}=await renderMessage(null,message,turn,undefined,{replyTo:null});
  const all=nodes(tree);
  assert.equal(all.find(node=>node.type==='SafeMessageMarkdown').props.text,message.text);
  assert.equal(all.some(node=>node.type==='AgentFileReadSummary'),false);
  const continuation=all.find(node=>node.type==='ContinueAgentFileReadingButton');
  assert.equal(continuation?.props.messageId,canContinue?file.messageId:undefined);
  assert.equal(all.some(node=>node.type==='ResearchTurnStatus'),turn===failed);
 }
});

test('host project questions and deadline notices render a single card with their original text and task',async()=>{
 for(const kind of ['decision','update']){
  const {tree,queries}=await renderMessage({...notice,kind}),all=nodes(tree);
  const [card,...otherCards]=all.filter(node=>node.type==='ChatProjectDelivery');
  assert.equal(otherCards.length,0);
  assert.equal(card.props.kind,kind);
  assert.equal(card.props.taskId,'work');
  assert.equal(card.props.text,fact.text);
  assert.equal(card.props.source,reply);
  assert.ok(!all.some(node=>['ChatSourceQuote','SafeMessageMarkdown','WorkTaskReceipt'].includes(node.type)));
  assert.equal(queries.find(query=>query.identity.startsWith('project-message:')).options.poll,false);
 }
});

test('the verified project result owns a single card using the exact canonical message and quote',async()=>{
 const {tree,queries,locations}=await renderMessage({...notice,kind:'result'}),all=nodes(tree);
 const card=all.find(node=>node.type==='ChatProjectDelivery');
 assert.equal(card.props.taskId,'work');
 assert.equal(card.props.kind,'result');
 assert.equal(card.props.messageId,fact.id);
 assert.equal(card.props.text,fact.text);
 assert.equal(card.props.source,reply);
 const locator={messageId:reply.messageId,sequence:reply.sequence};
 card.props.onLocateSource(locator);
 assert.deepEqual(locations,[{scope:'1:im',locator}]);
 assert.ok(!all.some(node=>['ChatSourceQuote','SafeMessageMarkdown','WorkTaskReceipt'].includes(node.type)));
 assert.equal(tree.props['data-canonical-message'],fact.id);
 assert.equal(queries.find(query=>query.identity.startsWith('project-message:')).options.poll,false);
});

test('ordinary assistant history renders and copies the reply body with one compact source',async()=>{
 const answer='我是你的个人助理。',text=JSON.stringify({plan:null,reply:answer});
 const {tree,queries,readable}=await renderMessage(null,{...fact,origin:'model',text});
 const all=nodes(tree);
 assert.equal(all.find(node=>node.type==='SafeMessageMarkdown').props.text,answer);
 assert.equal(all.find(node=>node.type==='ChatSourceQuote').props.text,reply.text);
 assert.equal(readable.at(-1),answer);
 assert.match(tree.props.className,/chat-assistant-reply/);
 assert.equal(queries.find(query=>query.identity.startsWith('project-message:')).enabled,false);
});

test('an authorized assistant sticker renders once and keeps readable text for copying and fallback',async()=>{
 const extension=JSON.stringify({type:'dafeiyu_sticker',version:1,id:'wave'});
 const fallback=assistantStickerFallback('wave');
 for(const text of [fallback,'你好，看到你啦。']){
  const {tree,readable}=await renderMessage(null,{...fact,origin:'model',text},undefined,undefined,{replyTo:null,sessionOnly:true,extension});
  const all=nodes(tree);
  assert.deepEqual(all.filter(node=>node.type==='ChatSticker').map(node=>node.props.stickerId),['wave']);
  assert.deepEqual(all.filter(node=>node.type==='SafeMessageMarkdown').map(node=>node.props.text),text===fallback?[]:[text]);
  assert.equal(readable.at(-1),text);
 }
 for(const overrides of [
  {extension:'{broken'},
  {extension:JSON.stringify({type:'dafeiyu_sticker',version:1,id:'not-supported'})},
  {extension:JSON.stringify({type:'dafeiyu_sticker',version:1,id:'heart'})},
  {sendID:'sdk-owner'},
  {withdrawn:true},
 ]){
  const {tree}=await renderMessage(null,{...fact,origin:'model',text:fallback},undefined,undefined,{replyTo:null,sessionOnly:true,extension,...overrides});
  const all=nodes(tree);
  assert.equal(all.some(node=>node.type==='ChatSticker'),false);
  assert.equal(all.find(node=>node.type==='SafeMessageMarkdown').props.text,fallback);
 }
});

test('the owner sticker appears once only in the canonical personal assistant history',async()=>{
 const text=`${personalStickerInputPrefix}挥手打招呼`;
 const message={...fact,origin:'human',senderContactId:'owner',text};
 const options={replyTo:null,sessionOnly:true,sendID:'sdk-owner'};
 const {tree,readable}=await renderMessage(null,message,undefined,undefined,options);
 const all=nodes(tree);
 assert.deepEqual(all.filter(node=>node.type==='ChatSticker').map(node=>node.props.stickerId),['wave']);
 assert.equal(all.some(node=>node.type==='SafeMessageMarkdown'),false);
 assert.equal(readable.at(-1),text);
 for(const override of [{sendID:'sdk-other'},{sessionOnly:false},{withdrawn:true}]){
  const {tree}=await renderMessage(null,message,undefined,undefined,{...options,...override});
  assert.equal(nodes(tree).some(node=>node.type==='ChatSticker'),false);
  assert.equal(nodes(tree).find(node=>node.type==='SafeMessageMarkdown').props.text,text);
 }
});

test('only an adjacent automatic assistant reply omits its inline source',async()=>{
 const previous={pointer:{messageId:reply.messageId,sequence:reply.sequence,conversationId:fact.conversationId}};
 const adjacent={...fact,origin:'model',sequence:reply.sequence+1};
 for(const [message,before,hasQuote] of [
  [adjacent,previous,false],
  [adjacent,undefined,true],
  [adjacent,{pointer:{...previous.pointer,conversationId:'other'}},true],
  [{...adjacent,origin:'human'},previous,true],
  [fact,previous,true],
 ]){
  const {tree}=await renderMessage(null,message,undefined,before);
  assert.equal(nodes(tree).some(node=>node.type==='ChatSourceQuote'),hasQuote);
 }
});

test('assistant prose stays visible and only authorized reference locations are folded', async () => {
 const text = '这是一段正常回复。\n\n【参考资料】是正文提到的章节标题。';
 const first = { sourceId:'folder_a', fileId:'file-a', relativePath:'方法.docx',
  locations:[{ revision:'a'.repeat(64), start:0, end:10 }] };
 const second = { ...first, locations:[...first.locations,{ revision:'a'.repeat(64), start:20, end:40 }] };
 const message = { ...fact, origin:'model', text, learnedSources:[first, second, { ...first, sourceId:'folder_b' }] };
 const reply = await renderMessage(null,message,undefined,undefined,{replyTo:null});
 const tree = nodes(reply.tree);
 assert.deepEqual(reply.readable,[text]);
 assert.equal(tree.find(node=>node.type==='SafeMessageMarkdown').props.text,text);
 const groups = tree.find(node=>node.type==='DeliveryReferences').props.groups;
 assert.equal(groups.length,2);
 assert.deepEqual(Array.from(groups,group=>[group.key,group.locations.length]),[['folder_a:file-a',2],['folder_b:file-a',1]]);
 const references = deliveryReferencesUi.DeliveryReferences({groups});
 assert.deepEqual(visibleNodes(references).filter(node=>node.type==='summary').map(node=>node.props.children),['参考资料（2 份）']);
 const expanded = {...references,props:{...references.props,open:true}};
 assert.deepEqual(visibleNodes(expanded).filter(node=>node.type==='summary').map(node=>node.props.children),['参考资料（2 份）','方法.docx','方法.docx']);
 const perFile = nodes(expanded).find(node=>node.type==='details'&&node!==expanded);
 assert.equal(visibleNodes(perFile).some(node=>node.type==='ul'),false);
 assert.ok(nodes(perFile).some(node=>node.type==='span'&&node.props.children==='版本 aaaaaaaa'));
 assert.ok(nodes(perFile).some(node=>node.type==='li'&&node.props.children[0]==='原文字符 1–10'));

 for(const options of [{withdrawn:true},{readError:'暂时无法核对权限'}]){
  const restricted=await renderMessage(null,message,undefined,undefined,{...options,replyTo:null});
  assert.equal(nodes(restricted.tree).some(node=>node.type==='DeliveryReferences'),false);
 }
});

test('bound-library references group a file’s pages and keep the exact excerpt request', async () => {
 const requests=[];
 let selected;
 const {ResearchReadSummary}=await load('../src/research/ResearchReadSummary.tsx',{
  'react/jsx-runtime':jsxRuntime,react:{useState:()=>[selected,value=>{selected=value;}]},
  antd:{Alert:'Alert',Button:'Button',Modal:'Modal'},'./api':{researchApi:(name,options)=>requests.push([name,options])},
  './DeliveryReferences':deliveryReferencesUi,'./delivery-references':deliveryReferences,'./research-read.scss':{},
  './useResearchRead':{useResearchRead(reader,_key,enabled){if(enabled)reader();return {}; }},
 });
 const citation={sourceId:'same_file',version:2,pageNumber:1,start:4,end:20};
 const read={status:'excerpts',sources:[
  {label:'R1',filename:'材料.pdf',citation},
  {label:'R2',filename:'材料.pdf',citation:{...citation,pageNumber:3,start:25,end:43}},
 ]};
 const summary=ResearchReadSummary({read});
 assert.deepEqual(visibleNodes(summary).filter(node=>node.type==='summary').map(node=>node.props.children),['参考资料（1 份）']);
 assert.equal(requests.length,0);
 nodes(summary).find(node=>node.type==='Button'&&node.props.children==='[R2] 第 3 页 · 字符 26–43').props.onClick();
 ResearchReadSummary({read});
 assert.deepEqual(JSON.parse(JSON.stringify(requests)),[['researchFileExcerpt',{
  params:{id:'same_file'},query:{version:2,pageNumber:3,start:25,end:43},
 }]]);
 const missing=visibleNodes(ResearchReadSummary({read:{status:'no_match',sources:[]}}));
 assert.ok(missing.some(node=>node.props.role==='status'&&node.props.children.includes('资料库中未找到匹配文字。')));
});

test('a canonical plain work receipt uses the verified task instead of nesting a card in its answer',async()=>{
 const turn={id:'turn',status:'succeeded',outputMessageId:fact.id,assistantReceipt:{kind:'work_task',taskId:'work'}};
 const {tree}=await renderMessage(null,{...fact,origin:'model',turnId:turn.id},turn);
 const all=nodes(tree),card=all.find(node=>node.type==='ChatProjectDelivery');
 assert.equal(card.props.kind,'receipt');
 assert.equal(card.props.taskId,'work');
 assert.ok(!all.some(node=>['ChatSourceQuote','SafeMessageMarkdown','PersonalReceiptCard'].includes(node.type)));
});

test('an ordinary system notice keeps its existing folded presentation',async()=>{
 const {tree}=await renderMessage(null),all=nodes(tree);
 assert.equal(all.some(node=>node.type==='details'&&node.props.className==='chat-system-notice'),true);
 assert.equal(all.some(node=>node.type==='WorkTaskReceipt'),false);
 assert.equal(all.some(node=>node.type==='ChatProjectDelivery'),false);
});

test('released welcome and morning greetings render and copy once as ordinary personal assistant messages',async()=>{
 const greetings=[
  '你好，我是你的个人助理。很高兴在 DeepChat 见到你！想聊聊手头的研究，或理一理接下来要做的事，随时给我发消息。',
  '早上好！今天想先从哪件事开始？有需要的话，我们可以一起理一理。',
  '早上好！祝你今天研究顺利。手头有什么想法，随时和我聊聊。',
  '早上好！如果今天有件事想推进，我们可以先聊聊第一步。',
 ];
 for(const text of greetings)for(const sessionOnly of [false,true]){
  const {tree,queries,readable}=await renderMessage(null,{...fact,text},undefined,undefined,{replyTo:null,sessionOnly});
  const all=nodes(tree);
  assert.match(tree.props.className,/chat-plain-message.*chat-assistant-reply/);
  assert.deepEqual(all.filter(node=>node.type==='SafeMessageMarkdown').map(node=>node.props.text),[text]);
  assert.equal(all.some(node=>['details','summary','ChatSourceQuote','ChatProjectDelivery'].includes(node.type)),false);
  assert.equal(readable.at(-1),text);
  assert.equal(queries.find(query=>query.identity.startsWith('project-message:')).enabled,false);
 }
});

test('personal reminders with a separate summary and group or system notices stay folded',async()=>{
 for(const [messageFact,kind,summary] of [
  [{...fact,text:'提醒：会议\n请准备数据。'},'personal','提醒：会议'],
  [{...fact,text:'群主已变更。'},'group','群主已变更。'],
  [{...fact,senderContactId:null,text:'服务通知。'},'personal','服务通知。'],
 ]){
  const {tree}=await renderMessage(null,messageFact,undefined,undefined,{replyTo:null,kind});
  const all=nodes(tree);
  assert.equal(all.find(node=>node.type==='details').props.className,'chat-system-notice');
  assert.equal(all.find(node=>node.type==='summary').props.children,summary);
  assert.equal(all.find(node=>node.type==='SafeMessageMarkdown').props.text,messageFact.text);
 }
});

test('actual task receipt opens its exact personal task without pretending model completion',async()=>{
 const navigations=[],jsx=(type,props)=>({type,props});
 const owner={contactId:'owner',displayName:'Task owner',kind:'human',status:'accepted'};
 const task=PersonalWorkTask.parse({
  id:'exact-work',title:'Research project',goal:null,owner,participants:[owner],status:'blocked',summaryOnly:false,
  conversationId:null,sourceConversationId:null,sourceMessageId:null,agentContactId:null,turnId:null,result:null,
  version:1,createdAt:'2026-12-01T00:00:00Z',updatedAt:'2026-12-01T00:00:00Z',allowedActions:[],
 });
 const imports={react:{useState:()=>[undefined,()=>{}],useLayoutEffect(){}},'react/jsx-runtime':{jsx,jsxs:jsx},antd:{Button:'Button'},'react-router-dom':{useNavigate:()=>path=>navigations.push(path)},
  './api':{},'./useResearchRead':{useResearchRead:()=>({data:{data:task}})},
  './usePersonalOperation':{usePersonalOperation:()=>({scope:'synthetic'})},'./PersonalAssistantPanel':{},'./personal-time':{},'./CreatedAgentChatButton':{},'./AssistantWorkTaskButton':{},
  './workbench-job-status':workbenchJobStatus,
  './ChatTeamTreePreview':{ChatTeamTreePreview:'ChatTeamTreePreview'},
  './workbench-links':{workbenchTaskPath:id=>'/workbench/personal/'+id},'./NativeWorkbenchTaskButton':{NativeWorkbenchTaskButton:'NativeWorkbenchTaskButton'}};
 const {WorkTaskReceipt}=await load('../src/research/PersonalReceiptCard.tsx',imports),all=nodes(WorkTaskReceipt({taskId:'exact-work'}));
 all.find(node=>node.type==='Button').props.onClick();
 assert.deepEqual(navigations,['/workbench/personal/exact-work']);
 assert.ok(all.some(node=>node.type==='p'&&node.props.children==='需要处理的问题'));

 task.status='ready';
 const collaborator={contactId:'collaborator',displayName:'Collaborator',kind:'human',status:'invited'};
 for(const [participants,expected] of [
  [[owner],'准备开始'],
  [[owner,collaborator],'等待成员参与'],
  [[owner,{...collaborator,status:'accepted'}],'准备开始'],
 ]){
  task.participants=participants;
  const receipt=nodes(WorkTaskReceipt({taskId:task.id}));
  assert.equal(receipt.find(node=>node.type==='p').props.children,expected);
 }
});

test('a claimed personal workbench receipt waits for return only for the same task and request',async()=>{
 const jsx=(type,props)=>({type,props}), layout=[];
 const task={id:'task-one',title:'Synthetic',participants:[],status:'running'};
 let claim, actorScope='owner-one';
 const imports={
  react:{useState:()=>[claim,update=>{claim=update(claim);}],useLayoutEffect:effect=>layout.push(effect)},
  'react/jsx-runtime':{jsx,jsxs:jsx},antd:{Button:'Button'},'react-router-dom':{useNavigate:()=>()=>{}},
  './api':{},'./useResearchRead':{useResearchRead:()=>({data:{data:task}})},
  './usePersonalOperation':{usePersonalOperation:(_active,panel)=>({scope:actorScope+':'+panel})},
  './PersonalAssistantPanel':{},'./personal-time':{},'./CreatedAgentChatButton':{},'./AssistantWorkTaskButton':{},
  './workbench-job-status':workbenchJobStatus,'./ChatTeamTreePreview':{},'./workbench-links':{},'./NativeWorkbenchTaskButton':{},
 };
 const {WorkTaskReceipt}=await load('../src/research/PersonalReceiptCard.tsx',imports);
 const render = (status, requestId='request-one', fields={}) => {
  task.workbenchJob={status,requestId,...fields};
  const tree=nodes(WorkTaskReceipt({taskId:task.id}));
  while(layout.length) layout.shift()();
  return tree.find(node=>node.type==='p').props.children;
 };
 assert.equal(render('pending_device'),'在等桌面工作台接手');
 assert.equal(render('running'),'桌面工作台已领取');
 assert.equal(render('pending_device'),'等待工作台回传进度或文件');
 assert.equal(render('pending_device','request-two'),'在等桌面工作台接手');
 assert.equal(render('running','request-two'),'桌面工作台已领取');
 task.id='task-two';
 assert.equal(render('pending_device','request-two'),'在等桌面工作台接手');
 render('running','request-two');
 actorScope='owner-two';
 assert.equal(render('pending_device','request-two'),'在等桌面工作台接手');
 render('running','request-two');
 assert.equal(render('pending_device','request-two',{authorizationRequired:true}),'等你确认工作台授权');
 assert.equal(render('pending_device','request-two'),'在等桌面工作台接手');
 render('running','request-two');
 assert.equal(render('pending_device','request-two',{failure:'execution_failed'}),'在等桌面工作台接手');
 render('running','request-two');
 assert.equal(render('blocked','request-two',{failure:'execution_failed'}),'工作台这次没能完成，可以打开任务查看');
 assert.equal(render('pending_device','request-two'),'在等桌面工作台接手');
 render('running','request-two');
 assert.equal(render('awaiting_review','request-two'),'文件已交付，等你查看');
});

test('delivery card uses exact historical files, prioritizes review, and folds the process',async()=>{
 const navigations=[],located=[];
 const window={};
 const task={id:'work',title:'Synthetic report',status:'awaiting_review',summaryOnly:false,allowedActions:['review'],result:{messageId:'delivery',summary:'newer content'}};
 let draft, readDraft;
 let shouldPoll, loaded=true;
 const imports={
  'react/jsx-runtime':jsxRuntime,antd:{Button:'Button'},'@ant-design/icons':{RollbackOutlined:'RollbackOutlined'},
  'react-router-dom':{useNavigate:()=>path=>navigations.push(path)},'./api':{},
  './NativeWorkbenchTaskButton':{NativeWorkbenchTaskButton:'NativeWorkbenchTaskButton'},
  './SafeMessageMarkdown':{__esModule:true,default:'SafeMessageMarkdown'},
  './TaskDeliveryDownload':{TaskDeliveryDownload:'TaskDeliveryDownload'},
  './useResearchRead':{useResearchRead:(reader,identity,enabled,options)=>{
   if(identity.startsWith('project-word-draft:')){
    readDraft=enabled ? reader : undefined;
    return {data:enabled ? draft : undefined};
   }
   shouldPoll=options.poll;
   return {data:loaded ? {data:task} : undefined};
  }},
  './workbench-job-status':workbenchJobStatus,
  './DeliverySummary':deliverySummary,'./DeliveryReferences':deliveryReferencesUi,'./delivery-references':deliveryReferences,
  './ResearchReadSummary':{ResearchReadSummary:'ResearchReadSummary'},
  './chat-project-delivery.scss':{},'./workbench-links':{workbenchTaskPath:id=>'/workbench/personal/'+id,
   nativeWorkbenchDeliveryPath:(id,message)=>`/dsh?task=${id}&taskKind=personal&deliveryMessage=${message}`},
 };
 const {ChatProjectDelivery}=await load('../src/research/ChatProjectDelivery.tsx',imports,window);
 const props={taskId:task.id,messageId:'delivery',kind:'result',text:'整理好了，你看一下。\n\n原版交付',source:reply,onLocateSource:location=>located.push(location)};
 const all=nodes(ChatProjectDelivery(props));
 assert.equal(shouldPoll(),false);
 assert.equal(all.find(node=>node.type==='h3').props.children,task.title);
 assert.equal(all.find(node=>node.type==='SafeMessageMarkdown').props.text,props.text);
 const review=all.find(node=>node.type==='Button');
 assert.equal(review.props.children,'查看并验收');
 assert.equal(review.props.type,'primary');
 review.props.onClick();
 assert.deepEqual(navigations,['/workbench/personal/work']);
 all.find(node=>node.type==='button').props.onClick();
 assert.equal(located[0].messageId,reply.messageId);
 assert.equal(located[0].sequence,reply.sequence);
 assert.equal(all.find(node=>node.type==='NativeWorkbenchTaskButton').props.target.taskId,'work');
 assert.equal(visibleNodes(ChatProjectDelivery(props)).some(node=>['button','NativeWorkbenchTaskButton'].includes(node.type)),false);

 const originalSource={kind:'note',locator:`research-library:original:v1:${'a'.repeat(64)}`,label:'原版提交.html'};
 const nextSource={kind:'note',locator:`research-library:next:v2:${'b'.repeat(64)}`,label:'另一版.html'};
 task.result.sources=[nextSource];
 const summary='网页主标题已改成「阶段成果」，其余内容保持原样。';
 const receiptProps={...props,kind:'workbench_result',text:'内部日志或模型原文不应出现在卡片',
  receipt:{sources:[originalSource],filesUnavailable:false,summary}};
 const workbench=visibleNodes(ChatProjectDelivery({...receiptProps,receipt:{sources:[originalSource],filesUnavailable:false}}));
 assert.equal(workbench[0].props['aria-label'],'工作台交付');
 assert.deepEqual(workbench.filter(node=>node.type==='p').map(node=>node.props.children),['待你验收。']);
 assert.equal(workbench.some(node=>node.type==='SafeMessageMarkdown'),false);
 assert.equal(workbench.find(node=>node.type==='TaskDeliveryDownload').props.locator,originalSource.locator);
 assert.equal(workbench.find(node=>node.type==='TaskDeliveryDownload').props.appearance,'receipt');
 assert.equal(workbench.find(node=>node.type==='Button').props.children,'查看并验收');
 assert.equal(workbench.some(node=>node.type==='NativeWorkbenchTaskButton'),false);
 assert.ok(workbench.findIndex(node=>node.type==='TaskDeliveryDownload')<workbench.findIndex(node=>node.type==='p'));
 const older=nodes(ChatProjectDelivery({...receiptProps,messageId:'older',receipt:{sources:[originalSource],filesUnavailable:false}}));
 assert.equal(older.find(node=>node.type==='TaskDeliveryDownload').props.locator,originalSource.locator);
 assert.equal(older.find(node=>node.type==='Button').props.children,'查看任务');
 const fileNameReceipt=`「${originalSource.label}」已交回，可以下载查看。`;
 const duplicate=nodes(ChatProjectDelivery({...receiptProps,text:fileNameReceipt,receipt:{sources:[originalSource],filesUnavailable:false,summary:fileNameReceipt}}));
 assert.equal(duplicate.some(node=>node.type==='p'&&node.props.children===fileNameReceipt),false);
 assert.equal(duplicate.some(node=>node.type==='SafeMessageMarkdown'),false);
 const withdrawn=nodes(ChatProjectDelivery({...receiptProps,text:fileNameReceipt,receipt:{sources:[],filesUnavailable:true,summary:fileNameReceipt}}));
 assert.equal(withdrawn.some(node=>node.type==='TaskDeliveryDownload'),false);
 assert.equal(withdrawn.find(node=>node.props.role==='status').props.children,'这次提交中有文件暂不可读取。');
 assert.equal(withdrawn.some(node=> node.type==='SafeMessageMarkdown'||node.props.children===fileNameReceipt),false);
 const legacy=nodes(ChatProjectDelivery({...receiptProps,receipt:undefined}));
 assert.equal(legacy.find(node=>node.type==='TaskDeliveryDownload').props.locator,nextSource.locator);
 const automaticResult=nodes(ChatProjectDelivery({...receiptProps,messageId:'older'}));
 assert.equal(automaticResult.find(node=>node.type==='p').props.children,summary);
 assert.equal(automaticResult.find(node=>node.type==='TaskDeliveryDownload').props.locator,originalSource.locator);
 const hasTaskActions=items=>items.some(node=>node.type==='Button'||node.type==='NativeWorkbenchTaskButton');
 assert.equal(automaticResult.find(node=>node.type==='Button').props.children,'查看任务');
 window.electronAPI={localDsh:{taskOpenDeliverySession:()=>{}}};
 task.workbenchJob={format:'html',status:'awaiting_review'};
 const desktop=nodes(ChatProjectDelivery({...receiptProps,messageId:'older'}));
 desktop.find(node=>node.type==='Button'&&node.props.children==='去工作台查看').props.onClick();
 assert.equal(navigations.at(-1),'/dsh?task=work&taskKind=personal&deliveryMessage=older');
 assert.equal(desktop.find(node=>node.type==='TaskDeliveryDownload').props.locator,originalSource.locator);
 assert.equal(desktop.some(node=>node.type==='NativeWorkbenchTaskButton'),false);
 let selectedVersion;
 const revisable={...receiptProps,messageId:'older',onRevise:()=>{selectedVersion='older';}};
 const versionActions=visibleNodes(ChatProjectDelivery(revisable));
 versionActions.find(node=>node.type==='Button'&&node.props.children==='继续修改').props.onClick();
 assert.equal(selectedVersion,'older');
 assert.equal(versionActions.find(node=>node.type==='TaskDeliveryDownload').props.locator,originalSource.locator);
 assert.equal(visibleNodes(ChatProjectDelivery({...revisable,receipt:{sources:[],filesUnavailable:true}}))
  .some(node=>node.props.children==='继续修改'),false);
 task.result.reviewComment='按最新审阅意见补充结论。';
 assert.equal(visibleNodes(ChatProjectDelivery(receiptProps)).some(node=>node.props.text===task.result.reviewComment),false);
 assert.equal(nodes(ChatProjectDelivery(receiptProps)).some(node=>node.props.text===task.result.reviewComment),true);
 delete task.result.reviewComment;
 delete window.electronAPI;
 delete task.workbenchJob;
 const failed=nodes(ChatProjectDelivery({...props,kind:'workbench_failure',messageId:'failed',text:'这次修改中断了，还没有交付文件。可以打开任务查看原因。'}));
 assert.equal(failed[0].props['aria-label'],'文件委托未完成');
 assert.equal(failed.find(node=>node.type==='SafeMessageMarkdown').props.text,'这次修改中断了，还没有交付文件。可以打开任务查看原因。');
 assert.equal(failed.some(node=>node.type==='TaskDeliveryDownload'),false);
 assert.equal(failed.find(node=>node.type==='Button').props.children,'查看任务');

 const update=nodes(ChatProjectDelivery({...props,kind:'update',text:'项目已到约定时间。仍有一项待交付。'}));
 assert.equal(shouldPoll(),false);
 assert.equal(update[0].props['aria-label'],'任务进展');
 assert.equal(update.find(node=>node.type==='Button').props.children,'查看任务');
 assert.equal(update.find(node=>node.type==='SafeMessageMarkdown').props.text,'项目已到约定时间。仍有一项待交付。');
 assert.equal(update.find(node=>node.type==='NativeWorkbenchTaskButton').props.target.taskId,'work');

 const historical=nodes(ChatProjectDelivery({...props,messageId:'previous',source:{...reply,withdrawn:true}}));
 assert.equal(historical.find(node=>node.type==='Button').props.children,'查看任务');
 assert.equal(historical.find(node=>node.type==='SafeMessageMarkdown').props.text,props.text);
 assert.equal(historical.some(node=>node.type==='button'),false);
 for(const result of [{accepted:true,changesRequested:false},{accepted:false,changesRequested:true}]){
  Object.assign(task.result,result);
  assert.equal(nodes(ChatProjectDelivery(props)).find(node=>node.type==='Button').props.children,'查看任务');
 }
 Object.assign(task.result,{accepted:false,changesRequested:false});
 for(const status of ['awaiting_review','running','blocked']){
  task.status=status;
  task.allowedActions=['review'];
  assert.equal(nodes(ChatProjectDelivery(props)).find(node=>node.type==='Button').props.children,'查看并验收');
  task.allowedActions=[];
  assert.equal(nodes(ChatProjectDelivery(props)).find(node=>node.type==='Button').props.children,'查看任务');
 }
 task.allowedActions=['review'];
 task.summaryOnly=true;
 const restricted=nodes(ChatProjectDelivery(props));
 assert.equal(restricted.find(node=>node.type==='Button').props.children,'查看任务');
 assert.equal(restricted.some(node=>node.type==='NativeWorkbenchTaskButton'),false);

 task.summaryOnly=false;
 task.workbenchJob={status:'pending_device'};
 const receipt=nodes(ChatProjectDelivery({...props,kind:'receipt',messageId:'dispatch'}));
 assert.equal(hasTaskActions(receipt),true);
 assert.equal(receipt.find(node=>node.props.role==='status').props.children,'在等桌面工作台接手');
 assert.equal(shouldPoll(),true);
 assert.equal(shouldPoll({data:task}),true);
 task.workbenchJob.status='running';
 assert.equal(shouldPoll({data:task}),true);
 task.workbenchJob.format='html';
 const dispatchProps={...props,kind:'receipt',messageId:'dispatch',text:'改好后在这里发给你。'};
 const automatic=nodes(ChatProjectDelivery(dispatchProps));
 assert.equal(automatic.find(node=>node.type==='SafeMessageMarkdown').props.text,'改好后在这里发给你。');
 assert.equal(automatic.find(node=>node.props.role==='status').props.children,'工作台正在处理。');
 assert.equal(hasTaskActions(automatic),false);
 assert.equal(nodes(ChatProjectDelivery({...receiptProps,receipt:undefined})).find(node=>node.type==='Button').props.children,'查看并验收');
 task.workbenchJob.status='pending_device';
 const waiting=nodes(ChatProjectDelivery({...props,kind:'receipt',messageId:'dispatch'}));
 assert.equal(waiting.find(node=>node.props.role==='status').props.children,'在等桌面工作台接手');
 assert.equal(hasTaskActions(waiting),false);
 task.workbenchJob.authorizationRequired=true;
 const auth=visibleNodes(ChatProjectDelivery(dispatchProps));
 assert.equal(auth.find(node=>node.props.role==='status').props.children,'等你确认工作台授权');
 assert.equal(auth.find(node=>node.type==='Button').props.children,'预览并决定');
 for (const format of ['docx','pptx','xlsx','pdf','tex']) {
  task.workbenchJob={format,delegation:true,status:'running'};
  const dispatch=nodes(ChatProjectDelivery(dispatchProps));
  assert.equal(dispatch.find(node=>node.type==='SafeMessageMarkdown').props.text,dispatchProps.text);
  assert.equal(hasTaskActions(dispatch),false);
  const delivered={...receiptProps,receipt:{sources:[{...originalSource,label:`合成成果.${format}`}],filesUnavailable:false,summary:'已交回这份文件。'}};
  window.electronAPI={localDsh:{taskOpenDeliverySession:()=>{}}};
  const items=nodes(ChatProjectDelivery(delivered));
  assert.equal(items.find(node=>node.type==='TaskDeliveryDownload').props.label,`合成成果.${format}`);
  assert.equal(items.some(node=>node.type==='NativeWorkbenchTaskButton'),false);
  items.find(node=>node.type==='Button'&&node.props.children==='去工作台查看').props.onClick();
  assert.equal(navigations.at(-1),'/dsh?task=work&taskKind=personal&deliveryMessage=delivery');
  assert.deepEqual(items.filter(node=>node.type==='Button').map(node=>node.props.children),['去工作台查看','查看并验收']);
  task.workbenchJob.status='blocked';
  task.workbenchJob.failure='unsupported_input';
  const blocked=nodes(ChatProjectDelivery(dispatchProps));
  assert.equal(blocked.find(node=>node.props.role==='status').props.children,'工作台无法读取这次要用的原件');
  assert.equal(blocked.find(node=>node.type==='Button').props.children,'查看任务');
 }
 const calls=[];
 const failureProps={...dispatchProps,kind:'workbench_failure',messageId:'failure',
  text:'这次没有生成可交付的文件。可以打开任务查看原因。'};
 task.workbenchJob={format:'docx',delegation:true,status:'blocked',failure:'missing_output',requestId:'current-request'};
 window.electronAPI={localDsh:{taskFailedWordDraft:async(...args)=>{calls.push(args);return draft;}}};
 assert.equal(nodes(ChatProjectDelivery(failureProps)).some(node=>node.props.children==='定位本机草稿'),false);
 draft={filename:'已保存的草稿.docx'};
 for (const current of [failureProps,dispatchProps]) {
  const card=nodes(ChatProjectDelivery(current));
  assert.equal(card.find(node=>node.props.role==='status').props.children.join(''),
   '本机已保存 Word 草稿「已保存的草稿.docx」。本次委托未完成。');
  assert.equal(card.some(node=>node.type==='SafeMessageMarkdown'||node.type==='TaskDeliveryDownload'),false);
  await readDraft();
  await card.find(node=>node.type==='Button'&&node.props.children==='定位本机草稿').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.slice(-2))),['describe','reveal'].map(action=>
   [{kind:'personal',taskId:task.id},'current-request',current.messageId,current.kind,action]));
 }
 task.workbenchJob.failure='authority_changed';
 assert.equal(nodes(ChatProjectDelivery(failureProps)).some(node=>node.props.children==='定位本机草稿'),false);
 assert.equal(readDraft,undefined);
 task.workbenchJob.failure='missing_output';
 task.summaryOnly=true;
 assert.equal(nodes(ChatProjectDelivery(failureProps)).some(node=>node.props.children==='定位本机草稿'),false);
 task.summaryOnly=false;
 delete task.workbenchJob.requestId;
 draft=undefined;
 delete window.electronAPI;
 loaded=false;
 const loading=nodes(ChatProjectDelivery(dispatchProps));
 assert.equal(loading.find(node=>node.type==='SafeMessageMarkdown').props.text,dispatchProps.text);
 assert.equal(loading.some(node=>node.type==='h3'),false);
 assert.equal(hasTaskActions(loading),false);
 assert.equal(hasTaskActions(nodes(ChatProjectDelivery({...receiptProps,receipt:undefined}))),false);
 delete task.workbenchJob.format;
 task.workbenchJob.status='awaiting_review';
 assert.equal(shouldPoll({data:task}),false);
});

test('SDK text, mentions, and quotes normalize only the known coordinator sender',async()=>{
 const state={generation:1,contacts:[],actor:null};
 const useResearchStore=selector=>selector(state);
 Object.assign(useResearchStore,{getState:()=>state,subscribe(){}});
 const MessageType={TextMessage:101,AtTextMessage:106,QuoteMessage:114};
 const {readableMessage,canonicalChatText,useCoordinatorSdkSender}=await load('../src/research/chat-reply.ts',{
  zustand:{create(init){return {getState:init,subscribe(){}};}},
  '@openim/wasm-client-sdk':{MessageType},
  '@research-agent-platform/contracts':{assistantReplyText},
  '@/store':{},'./store':{useResearchStore},
 });
 const body='这是保留换行的助手回复。\n\n第二段。',envelope=JSON.stringify({plan:null,reply:body});
 const examples=[
  {contentType:MessageType.TextMessage,textElem:{content:envelope}},
  {contentType:MessageType.AtTextMessage,atTextElem:{text:envelope}},
  {contentType:MessageType.QuoteMessage,quoteElem:{text:envelope}},
 ];
 assert.equal(useCoordinatorSdkSender('assistant-sdk'),false);
 assert.equal(readableMessage({...examples[0],sendID:'assistant-sdk'}),envelope);
 state.session={coordinator:{peerUserID:'assistant-sdk'}};
 assert.equal(useCoordinatorSdkSender('assistant-sdk'),true);
 for(const message of examples){
  assert.equal(readableMessage({...message,sendID:'assistant-sdk'}),body);
  assert.equal(readableMessage({...message,sendID:'human-sdk',senderNickname:'助手'}),envelope);
 }
 assert.equal(canonicalChatText({text:envelope,origin:'human',senderContactId:'human'}),envelope);
 for(const text of [
  '{"plan":{},"reply":"r"}','{"plan":null,"reply":" "}','{"plan":null,"reply":"r","extra":true}',
  '{"reply":"r"}','{"plan":null,"reply":false}','{"plan":null,"reply":','普通内容',
 ])assert.equal(assistantReplyText(text),text);
});
