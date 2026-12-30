import { assistantDailySidebar } from "./assistant-daily-sidebar";

/** Official local Cordis extension, loaded by the launch overlay. Private text
 * stays in memory and is keyed by the exact DSH Session, never by cwd. */
export const nativeTaskContextPlugin = String.raw`
export const name = 'acceptcat-task-context';
export function apply(ctx, config) {
  const contexts = new Map();
  const feedback = new Map();
  const managedJob = id => typeof id === 'string' && id.startsWith('acceptcat-job-');
  const htmlJob = id => id.startsWith('acceptcat-job-html-');
  const writingTool = 'acceptcat_workbench_write';
  const editTool = 'acceptcat_workbench_edit';
  const sourcesTool = 'acceptcat_workbench_sources';
  const allowedTools = id => [sourcesTool, htmlJob(id) ? editTool : writingTool];
  const scopes = new Map();
  const managedReads = new Map();
  const call = async (operation, body) => {
    const response = await fetch(config.baseURL + '/acceptcat/' + operation, {
      method:'POST', headers:{'content-type':'application/json',authorization:'Bearer '+process.env.ACCEPTCAT_DSH_TOKEN},
      body:JSON.stringify(body), signal:AbortSignal.timeout(25000), redirect:'error',
    });
    if(!response.ok)throw Error('DeepChat 任务背景当前不可核验，请重新连接任务。');
    return response.json();
  };
  ctx.inject(['systemPrompt'], scope => scope.effect(() => scope.systemPrompt.context({
    name:'acceptcat:task-context', order:70,
    text:assembly=>contexts.get(assembly.scope?.session?.id)||'',
  })));
  ctx.inject(['tools'], scope => {
    const toolOutput={schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};
    const text={type:'string'};
    const finish=scope.tools.guard(exec => {
      const id=exec.agent?.session?.id;
      const selected=exec.name===writingTool||exec.name===editTool||exec.name===sourcesTool;
      const format=scopes.get(id);
      if(managedJob(id)) return format&&(exec.name===sourcesTool||exec.name===(format==='html'?editTool:writingTool))
        ?undefined:'该助理任务只可读取已授权的任务资料并写入指定的一份成果。';
      if(selected) return '这项工具只在服务已授权的助理工作台任务中可用。';
    });
    const sources=scope.tools.register({name:sourcesTool,description:'读取这次助理工作台任务已授权的原件和可用的写作参考。网页修改时返回原件 HTML 源码。',
      parameters:{type:'object',properties:{},additionalProperties:false},output:toolOutput,
      execute:async(_args,exec)=>JSON.stringify(await call('task-sources',{sessionId:exec.agent.session.id}))});
    const writer=scope.tools.register({name:writingTool,description:'保存本任务已检查的一份实际工作台文件。Word 只有标题和正文时传 title 与 body，仅有明确章节时传 sections。PPTX 和其他分节文件使用 sections，其中 PPTX 每节为一张幻灯片。XLSX 使用 rows。',
      parameters:{type:'object',properties:{title:text,body:text,sections:{type:'array',items:{type:'object',properties:{title:text,body:text},required:['title','body'],additionalProperties:false}},
        rows:{type:'array',items:{type:'array',items:text}}},required:['title'],additionalProperties:false},output:toolOutput,
      execute:async(document,exec)=>{
        exec.signal.throwIfAborted();
        return JSON.stringify(await call('task-output',{sessionId:exec.agent.session.id,document}));
      }});
    const editor=scope.tools.register({name:editTool,description:'按顺序替换原 HTML 内准确且仅出现一处的片段，核对后保存一份修订稿。每处修改外的字节原样保留。',
      parameters:{type:'object',properties:{replacements:{type:'array',items:{type:'object',properties:{oldText:text,newText:text},required:['oldText','newText'],additionalProperties:false}}},required:['replacements'],additionalProperties:false},output:toolOutput,
      execute:async(document,exec)=>{
        exec.signal.throwIfAborted();
        return JSON.stringify(await call('task-output',{sessionId:exec.agent.session.id,document}));
      }});
    let stopped=false, retry;
    const announce=()=>{void call('task-worker-ready',{version:1}).catch(()=>{if(!stopped)retry=setTimeout(announce,2000);});};
    announce();
    scope.effect(()=>()=>{stopped=true;clearTimeout(retry);finish();sources();writer();editor();});
  });
  ctx.on('agent/created', ({agent}) => {
    const id=agent.session.id;
    if(!managedJob(id))return;
    // The loop assembles wire schemas before agent/pre-step. Declare the
    // presentation on its scoped tools service before the first assembly.
    agent.ctx.tools.restrict({allow:allowedTools(id)});
    agent.ctx.tools.presentAs('native');
  });
  ctx.on('system-prompt/assemble', async (_assembly, input, next) => {
    const assembled=await next();
    const id=input.scope?.session?.id;
    if(!managedJob(id))return assembled;
    // Agent-owned tools can be registered after inherited restrictions.
    // The prompt assembly hook filters those schemas without affecting the
    // owning preset or granting execution authority to a visible tool.
    const allowed=allowedTools(id);
    return {...assembled,tools:assembled.tools.filter(tool=>allowed.includes(tool.name))};
  });
  ctx.on('agent/pre-step', async ({agent}, next) => {
    const id=agent.session.id;
    if(!/^acceptcat-[A-Za-z0-9_-]{1,128}$/.test(id))return next();
    contexts.delete(id);
    await feedback.get(id);
    scopes.delete(id);
    const managed=managedJob(id), read={};
    if(managed)managedReads.set(id,read);
    const value=await call('task-context',{sessionId:id});
    if(managed){
      if(managedReads.get(id)!==read||!value.workbenchFormat||(value.workbenchFormat==='html')!==htmlJob(id))
        throw Error('本轮助理工作没有服务端授权。');
      scopes.set(id,value.workbenchFormat);
    }
    if(value.content)contexts.set(id,value.content);
    return next();
  });
  ctx.on('session/event',(session,event)=>{
    if(!/^acceptcat-[A-Za-z0-9_-]{1,128}$/.test(session.id))return;
    if(managedJob(session.id)){
      if(event.type==='turn/end'){
        scopes.delete(session.id);
        managedReads.delete(session.id);
        contexts.delete(session.id);
      }
      return;
    }
    if(event.type!=='user/message'||!['user','user-rpc'].includes(event.data?.source?.kind))return;
    const text=(event.data.content||[]).filter(p=>p.type==='text').map(p=>p.text).join('\n');
    if(text.length>2000||!/^(?:以后|请记住|记住|纠正|更正|我(?:更)?希望)/u.test(text.trim()))return;
    const pending=(feedback.get(session.id)||Promise.resolve()).then(()=>call('task-feedback',{sessionId:session.id,seq:event.seq,messageId:event.data.id,text}))
      .catch(()=>{ctx.logger.warn('DeepChat 习惯反馈暂不可用；本次要求仍在原会话。');});
    feedback.set(session.id,pending);
    void pending.finally(()=>{if(feedback.get(session.id)===pending)feedback.delete(session.id);});
  });
  ctx.effect(()=>()=>{contexts.clear();scopes.clear();managedReads.clear();});
}
`;

export function buildNativeTaskContextClient(brand: string) {
  return String.raw`
window.__ModuleLoader__.load({id:'acceptcat-task-context',factory:(loadDshModule)=>{
const inject=['sessions','workspaces','uiWorkspace','layout','slots','conversation','uiConversation'${brand ? ",'locale'" : ''}];
function apply(ctx){
  ${brand}
  ${assistantDailySidebar}
  ctx.effect(()=>{
    const info=ctx.layout?.panelInfo;
    const bridge=window.__DSH_WORKBENCH_PANEL__;
    if(!info||!bridge)return;
    let reported;
    const report=(force=false)=>{
      const id=info.getSnapshot().activePanelId;
      if(!force&&reported?.id===id)return;
      const attempt={id};
      reported=attempt;
      void bridge.report(id).catch(()=>{if(reported===attempt)reported=undefined;});
    };
    const unsubscribe=info.subscribe(()=>report());
    const request=()=>report(true);
    window.addEventListener('dsh-workbench-panel-request',request);
    request();
    return ()=>{unsubscribe();window.removeEventListener('dsh-workbench-panel-request',request);};
  },'DeepChat workbench panel');
  const {jsx: composerNode}=loadDshModule('react/jsx-runtime');
  const {useEffect,useRef,useState,useSyncExternalStore}=loadDshModule('react');
  const previewPolicy="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";
  const fileBridge=window.__DSH_CONVERSATION_FILES__;
  const managedFileSession=sessionId=>fileBridge&&sessionId?.startsWith('acceptcat-job-');
  if(fileBridge){
    const sourceNode='deepchat-conversation-source';
    // Project a sibling of the durable input so the native bubble and actions remain intact.
    // Main matches this native message to the task's request and rechecks its source grant.
    ctx.uiConversation.events.register({
      kind:sourceNode,target:'chat',
      match:{'user/message':event=>{
        const {id,source}=event.data;
        return event.surfaceOp==='append'&&['user','user-rpc'].includes(source?.kind)&&
          typeof source.rpcId==='string'&&source.rpcId
          ? {id:String(id),role:'start'} : null;
      }},
      start:(_context,{event})=>({inputSeq:event.seq}),
      update:context=>context.state,
      buildViewNode:({key,id,state,start})=>state&&start ? ({
        key,id,target:'chat',kind:sourceNode,anchorSeq:state.inputSeq+0.1,
        location:start.location,visibility:'visible',groupTree:'input',data:state,
      }) : null,
    });
    const chatNode='conversation.chat.node';
    ctx.slots.inject(chatNode,()=>ctx.slots.register({
      name:chatNode,key:sourceNode,inject:sessionId=>({sessionId}),
    },({node,sessionId})=>{
      if(!managedFileSession(sessionId))return null;
      const seq=node.data.inputSeq;
      return composerNode(ConversationFile,{sessionId,seq,kind:'source'},sessionId+':source:'+seq);
    }));
  }
  const deliveryTail='conversation.chat.turnTail';
  ctx.slots.inject(deliveryTail,()=>ctx.slots.register({
    name:deliveryTail,id:'deepchat-conversation-delivery',
    inject:sessionId=>({sessionId}),
  },({sessionId,turn})=>{
    const endSeq=turn?.end?.seq;
    if(!managedFileSession(sessionId)||turn?.end?.data.reason?.kind!=='completed'||!endSeq)return null;
    return composerNode(ConversationFile,{sessionId,seq:endSeq,kind:'delivery'},sessionId+':delivery:'+endSeq);
  }));
  const fileButtonStyle={background:'transparent',border:'0',color:'inherit',cursor:'pointer',font:'inherit',
    textDecoration:'underline',overflowWrap:'anywhere',minWidth:0,textAlign:'left'};
  const menuButtonStyle={display:'block',width:'100%',padding:'6px 10px',border:'0',borderRadius:'4px',
    background:'transparent',color:'inherit',cursor:'pointer',font:'inherit',textAlign:'left'};
  function ConversationFile({sessionId,seq,kind}){
    const isSource=kind==='source';
    const [file,setFile]=useState();
    const [preview,setPreview]=useState();
    const [busy,setBusy]=useState(false);
    const [failure,setFailure]=useState('');
    const dialog=useRef(null);
    const menu=useRef(null);
    useEffect(()=>{
      let current=true,request=0;
      const refresh=()=>{
        const reading=++request;
        void fileBridge.describe(kind,sessionId,seq).then(value=>{
          if(current&&request===reading)setFile(value);
        }).catch(()=>{if(current&&request===reading)setFile(undefined);});
      };
      const ready=({detail})=>{if(detail===sessionId)refresh();};
      refresh();
      if(!isSource)window.addEventListener('dsh-file-delivery-ready',ready);
      return ()=>{current=false;if(!isSource)window.removeEventListener('dsh-file-delivery-ready',ready);};
    },[kind,sessionId,seq,isSource]);
    useEffect(()=>{
      if(preview&&dialog.current&&!dialog.current.open)dialog.current.showModal();
    },[preview]);
    if(!file)return null;
    const {filename,primary}=file;
    const fileLabel=isSource?'源文件 · '+filename:filename;
    const primaryLabel=primary==='preview'?'预览':primary==='reveal'?'在文件夹中显示':'用默认应用打开';
    const showContextMenu=event=>{
      if(busy||!menu.current)return;
      event.preventDefault();
      event.stopPropagation();
      const node=menu.current;
      if(!node.matches(':popover-open'))node.showPopover();
      node.style.left=Math.max(0,Math.min(event.clientX,window.innerWidth-node.offsetWidth))+'px';
      node.style.top=Math.max(0,Math.min(event.clientY,window.innerHeight-node.offsetHeight))+'px';
      node.querySelector('button')?.focus();
    };
    const perform=async action=>{
      if(busy)return;
      if(menu.current?.matches(':popover-open'))menu.current.hidePopover();
      setBusy(true);
      setFailure('');
      try{
        const value=await fileBridge.perform(kind,sessionId,seq,action);
        if(action==='preview'&&typeof value?.html==='string')setPreview(value);
        else if(value?.openFailed)setFailure('打开失败，请检查本机是否已为此文件类型设置默认应用。');
        else if(!value?.done)throw Error();
      }catch{
        setFailure(action==='preview'?'暂时无法预览，请核对文件权限或版本后重试。':
          '本机文件无法'+(action==='reveal'?'定位':'打开')+'，请核对权限与文件版本。');
      }finally{setBusy(false);}
    };
    return composerNode('div',{
      style:{display:'flex',flexWrap:'wrap',alignItems:'baseline',gap:'4px',overflowWrap:'anywhere',
        ...(isSource?{justifyContent:'flex-end'}:{})},
      children:[
        !isSource&&composerNode('span',{children:'交付物：'},'label'),
        composerNode('button',{
          type:'button',disabled:busy,onClick:()=>perform(primary),onContextMenu:showContextMenu,title:primaryLabel+' '+filename,
          style:fileButtonStyle,children:fileLabel,
        },'file'),
        primary!=='reveal'&&composerNode('button',{
          type:'button',disabled:busy,onClick:()=>perform('reveal'),'aria-label':'在文件夹中显示 '+filename,
          style:fileButtonStyle,children:'在文件夹中显示',
        },'reveal'),
        composerNode('div',{
          ref:menu,popover:'auto',role:'group','aria-label':fileLabel+'的操作',
          style:{position:'fixed',inset:'auto',margin:0,padding:'4px',minWidth:'148px',fontSize:'13px',
            border:'1px solid color-mix(in srgb, CanvasText 20%, transparent)',borderRadius:'6px',
            background:'Canvas',color:'CanvasText',boxShadow:'0 4px 14px rgb(0 0 0 / 14%)'},
          children:[
            composerNode('button',{type:'button',style:menuButtonStyle,onClick:()=>perform(primary),children:primaryLabel},'primary'),
            primary!=='reveal'&&composerNode('button',{type:'button',style:menuButtonStyle,onClick:()=>perform('reveal'),children:'在文件夹中显示'},'reveal'),
          ],
        },'menu'),
        failure&&composerNode('span',{role:'alert',children:failure},'error'),
        preview&&composerNode('dialog',{
          ref:dialog,'aria-label':preview.filename,onClose:()=>setPreview(undefined),
          style:{width:'min(940px, 90vw)',maxHeight:'90vh',padding:0,border:'1px solid currentColor',borderRadius:'10px',background:'Canvas',color:'CanvasText'},
          children:[
            composerNode('header',{
              style:{display:'flex',alignItems:'center',justifyContent:'space-between',gap:'12px',padding:'12px 16px'},
              children:[
                composerNode('strong',{children:preview.filename},'name'),
                composerNode('button',{type:'button',onClick:()=>dialog.current?.close(),children:'关闭'},'close'),
              ],
            },'header'),
            composerNode('iframe',{
              title:preview.filename,sandbox:'',csp:previewPolicy,referrerPolicy:'no-referrer',
              srcDoc:'<!doctype html><meta http-equiv="Content-Security-Policy" content="'+previewPolicy+'"><body inert>'+preview.html,
              style:{display:'block',width:'100%',height:'min(66vh, 660px)',border:'0',background:'#fff'},
            },'preview'),
          ],
        },'dialog'),
      ],
    });
  }
  let active;
  const initialized=new Set(), listeners=new Set();
  const subscribe=listener=>{listeners.add(listener);return ()=>listeners.delete(listener);};
  const notify=()=>{
    listeners.forEach(listener=>listener());
  };
  const filesSlot='conversation.input.dock';
  ctx.slots.inject(filesSlot,()=>ctx.slots.register({
    name:filesSlot,id:'deepchat-assistant-document-files',order:-10,
    inject:sessionId=>({sessionId}),
  },({sessionId})=>{
    const files=useSyncExternalStore(subscribe,()=>active?.sessionId===sessionId?active.files:undefined);
    if(!files)return null;
    return composerNode('div',{
      'aria-label':'工作区原件',role:'group',
      style:{display:'flex',flexWrap:'wrap',alignItems:'center',gap:'6px',fontSize:'12px',minWidth:0},
      children:files.length ? [
        composerNode('span',{children:'已带入'},'caption'),
        ...files.map(({filename,localName})=>composerNode('span',{
          title:localName,style:{maxWidth:'100%',overflowWrap:'anywhere',padding:'3px 8px',
            borderRadius:'6px',border:'1px solid color-mix(in srgb, currentColor 18%, transparent)'},
          children:filename,
        },localName)),
      ] : composerNode('span',{children:'工作区暂无已带入的原件'}),
    });
  }));
  function clearComposer(){
    if(!active)return;
    active.unsubscribe();
    active=undefined;
    notify();
  }
  function trackComposer(sessionId,binding,composer){
    const bridge=window.__DSH_ASSISTANT_COMPOSER__;
    if(!bridge)throw Error('工作台草稿连接暂不可用。');
    clearComposer();
    const input=ctx.conversation.input;
    if(!initialized.has(sessionId)&&typeof composer.draft==='string'){
      input.requestDraftInitialization(binding,{prompt:composer.draft,whenDraftExists:'keep'});
    }
    initialized.add(sessionId);
    if(initialized.size>100)initialized.delete(initialized.values().next().value);
    const state=input.for(binding.ctx).state;
    let last, revision=0;
    const save=()=>{
      const {draft}=state.getSnapshot();
      if(draft===last)return;
      last=draft;
      void bridge.saveDraft(sessionId,composer.token,++revision,draft,Date.now()).catch(()=>{if(last===draft)last=undefined;});
    };
    active={sessionId,token:composer.token,files:composer.files,unsubscribe:state.subscribe(save)};
    notify();
    save();
  }
  const filesChanged=({detail})=>{
    if(active&&active.sessionId===detail?.sessionId&&active.token===detail.token&&Array.isArray(detail.files)){
      active.files=detail.files;
      notify();
    }
  };
  const composerCleared=({detail})=>{
    if(active&&active.sessionId===detail?.sessionId&&active.token===detail.token)clearComposer();
  };
  const pending=new Set();
  let latestOpen;
  const open=async(event)=>{
    const {sessionId,nonce,composer}=event.detail||{};
    if(typeof sessionId!=='string'||!/^acceptcat-[A-Za-z0-9_-]{1,128}$/.test(sessionId)||pending.has(nonce))return;
    pending.add(nonce);
    latestOpen=nonce;
    let error='';
    try{
      for(let attempt=0;attempt<80;attempt++){
        await ctx.sessions.refresh();
        if(latestOpen!==nonce)throw Error('任务会话已切换。');
        if(ctx.sessions.list.getSnapshot().byId[sessionId])break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      ctx.uiWorkspace.openSession(sessionId);
      await new Promise(resolve=>queueMicrotask(resolve));
      if(latestOpen!==nonce||!(ctx.sessions.list.getSnapshot().byId[sessionId]?.retainedBy?.mainView>0))throw Error('未选中对应任务会话。');
      if(composer){
        const binding=ctx.sessions.binding(sessionId);
        if(!binding)throw Error('未选中对应任务会话。');
        trackComposer(sessionId,binding,composer);
      }else clearComposer();
    }catch(e){error=e.message||'任务会话无法打开。';}
    pending.delete(nonce);
    window.dispatchEvent(new CustomEvent('acceptcat-task-opened',{detail:{sessionId,nonce,error}}));
  };
  ctx.effect(()=>{
    window.addEventListener('acceptcat-open-task',open);
    window.addEventListener('dsh-assistant-composer-files',filesChanged);
    window.addEventListener('dsh-assistant-composer-clear',composerCleared);
    return ()=>{
      window.removeEventListener('acceptcat-open-task',open);
      window.removeEventListener('dsh-assistant-composer-files',filesChanged);
      window.removeEventListener('dsh-assistant-composer-clear',composerCleared);
      clearComposer();
      initialized.clear();
    };
  });
  window.dispatchEvent(new CustomEvent('acceptcat-task-client-ready'));
}
return {inject,apply};
}});
`;
}
