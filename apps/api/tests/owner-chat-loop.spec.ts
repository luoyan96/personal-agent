import { describe,it,expect,vi } from 'vitest'
import { runOwnerReadLoop,wantsOwnerRead } from '../src/owner-chat-loop.js'
import type { ModelCall, ModelResult } from '../src/execution-worker.js'
import { hash } from '../src/auth.js'

const output=(text:string,inputTokens=100,outputTokens=100):ModelResult=>({text,inputTokens,outputTokens,elapsedMs:10,failure:null})
const request=(query:string)=>JSON.stringify({kind:'read',request:{kind:'search_tasks',query}})
function run(call:ModelCall,maxTokens=16000,signal=new AbortController().signal){
 const activity=vi.fn(),read=vi.fn((request)=>({request,data:{state:'available',records:[]},sources:[],fingerprint:hash('empty')}))
 const result=runOwnerReadLoop({initial:{system:'Owner chat',prompt:JSON.stringify({currentRequest:'查询我的任务'}),model:'synthetic',maxTokens:4096,timeoutMs:90000},budget:{maxTokens,maxSeconds:90},call,signal,credential:{apiKey:'synthetic'},authorize:()=>{},read,activity})
 return {result,read,activity}
}

describe('bounded owner read protocol',()=>{
 it.each(['上次定的标题是啥','昨天我们聊了啥','我的计划到哪一步了','查一下我的待办','Which tasks are pending?'])('recognizes natural recall and status questions: %s',text=>expect(wantsOwnerRead(text)).toBe(true))
 it.each(['你好','这组数据能说明因果吗？','你能读我所有记忆吗？','帮我记下这个待办'])('keeps other conversation routes eligible for their existing handlers: %s',text=>expect(wantsOwnerRead(text)).toBe(false))
 it('limits four provider calls and three distinct reads even when the model keeps requesting data',async()=>{
  let calls=0
  const value=run(async()=>output(request(`query ${++calls}`)))
  expect(await value.result).toMatchObject({failure:null,inputTokens:400,outputTokens:400,text:'这次查询没有完成。请补充你想查的具体记录或范围。'})
  expect(calls).toBe(4)
  expect(value.read).toHaveBeenCalledTimes(3)
  expect(value.activity).toHaveBeenCalledWith('composing')
 })
 it('stops before another call if the remaining budget cannot accommodate the prompt',async()=>{
  let calls=0
  const value=run(async()=>{calls++;return output(request('one'),14000,100)})
  expect(await value.result).toMatchObject({failure:null,inputTokens:14000,outputTokens:100})
  expect(calls).toBe(1)
 })
 it('preserves reported usage and blocks further reads after cancellation',async()=>{
  const controller=new AbortController()
  const value=run(async()=>{controller.abort();return output(request('one'))},16000,controller.signal)
  expect(await value.result).toMatchObject({failure:'MODEL_FAILED',inputTokens:100,outputTokens:100,text:''})
  expect(value.read).not.toHaveBeenCalled()
 })
 it.each(['{"kind":"read","request":{"kind":"delete_task","id":"1"}}','{"kind":"read","request":','{"kind":"read","request":{"kind":"search_tasks","query":"x","ownerId":"someone"}}','{"kind":"answer","answer":"{\\"kind\\":\\"read\\"}"}'])('does not treat malformed or unlisted protocol as a read or final text: %s',async(text)=>{
  const value=run(async()=>output(text))
  expect(await value.result).toMatchObject({failure:null,text:'这次查询没有完成。请补充你想查的具体记录或范围。'})
  expect(value.read).not.toHaveBeenCalled()
 })
})
