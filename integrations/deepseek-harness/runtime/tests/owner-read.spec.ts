import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const schema = {
  type: 'object',
  properties: {kind: {const: 'search_tasks'}, query: {type: 'string'}},
  required: ['kind', 'query'], additionalProperties: false,
}
const request = {kind: 'search_tasks', query: '合成任务'}
const valid = {name: 'owner_read', arguments: JSON.stringify(request)}

describe('pinned official Messages adapter: bounded native owner read', () => {
  it.each([
    {name: 'one native invocation', tools: [valid], stop: 'tool_use', text: JSON.stringify({kind:'read',request}), failure: null},
    {name: 'multiple invocations', tools: [valid, valid], stop: 'tool_use', text: '{"kind":"invalid"}', failure: null},
    {name: 'unrecognized invocation', tools: [{...valid, name: 'other_tool'}], stop: 'tool_use', text: '{"kind":"invalid"}', failure: null},
    {name: 'unexpected native invocation with end turn', tools: [valid], stop: 'end_turn', text: '{"kind":"invalid"}', failure: null},
    {name: 'tool stop without invocation', tools: [], stop: 'tool_use', text: '{"kind":"invalid"}', failure: null},
    {name: 'malformed native arguments', tools: [{...valid, arguments: '{"kind":'}], stop: 'tool_use', text: '', failure: 'MALFORMED_RESPONSE'},
    {name: 'truncated invocation', tools: [{...valid, arguments: '{"kind":'}], stop: 'max_tokens', text: '', failure: 'OUTPUT_LIMIT'},
    {name: 'ordinary answer with tool available', tools: [], stop: 'end_turn', text: '合成回复', failure: null},
  ])('$name', async fixture => {
    const seen: unknown[] = []
    const server = createServer((req, res) => {
      let body = ''; req.on('data', chunk => { body += String(chunk) })
      req.on('end', () => {
        seen.push(JSON.parse(body).tools)
        const events: object[] = [
          {type:'message_start',message:{usage:{input_tokens:25,output_tokens:0}}},
          {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
          {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'合成回复'}},
          {type:'content_block_stop',index:0},
        ]
        for (const [offset, tool] of fixture.tools.entries()) {
          const index = offset + 1
          events.push({type:'content_block_start',index,content_block:{type:'tool_use',id:`tool-${index}`,name:tool.name,input:{}}})
          for (const part of [tool.arguments.slice(0, 8), tool.arguments.slice(8)]) {
            events.push({type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json:part}})
          }
          events.push({type:'content_block_stop',index})
        }
        events.push({type:'message_delta',delta:{stop_reason:fixture.stop},usage:{output_tokens:12}}, {type:'message_stop'})
        res.writeHead(200, {'content-type':'text/event-stream'})
        res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('Expected loopback address')
      const env: NodeJS.ProcessEnv = {DEEPSEEK_API_KEY:'sk-synthetic-owner-read',DEEPSEEK_BASE_URL:`http://127.0.0.1:${address.port}/anthropic`}
      for (const name of ['SystemRoot','WINDIR','PATH','TEMP','TMP']) if (process.env[name]) env[name] = process.env[name]
      const child = spawn(process.execPath, [resolve('integrations/deepseek-harness/runtime/dist/cli.js')], {env,windowsHide:true,stdio:['pipe','pipe','pipe']})
      const output: Buffer[] = []; child.stdout.on('data', chunk => {output.push(chunk)}); child.stderr.resume()
      const ended = new Promise<number | null>((resolve, reject) => {child.once('error', reject); child.once('close', resolve)})
      child.stdin.end(JSON.stringify({system:'Synthetic owner read only.',prompt:'Lookup synthetic data.',model:'deepseek-flash',maxTokens:128,timeoutMs:3000,ownerReadSchema:schema,stream:true}))
      try {
        expect(await ended).toBe(0)
        expect(seen).toEqual([[{name:'owner_read',description:expect.any(String),input_schema:schema}]])
        const frames = Buffer.concat(output).toString('utf8').trim().split('\n').map(line => JSON.parse(line))
        expect(frames).toEqual([{type:'result',result:expect.objectContaining({
          text:fixture.text, failure:fixture.failure,
          inputTokens:fixture.failure==='MALFORMED_RESPONSE'?null:25,
          outputTokens:fixture.failure==='MALFORMED_RESPONSE'?null:12,
        })}])
      } finally { if (child.exitCode === null) child.kill() }
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  }, 10000)
})
