import { describe, expect, it } from 'vitest'
import { parseOwnerSemanticRoute } from '../src/owner-semantic-route.js'
import type { ModelResult } from '../src/execution-worker.js'

function classify(value: object) {
  const result: ModelResult = { text: JSON.stringify(value), failure: null, inputTokens: 100, outputTokens: 20, elapsedMs: 10 }
  return parseOwnerSemanticRoute(result, [])
}

describe('semantic personal checklist routes', () => {
  it('downgrades a checklist query without mutation evidence to a read', () => {
    expect(classify({kind:'todo',query:'当前需要执行的个人任务'})).toEqual({kind:'read',query:'当前需要执行的个人任务'})
    expect(classify({kind:'todo',query:'光谱仪',evidence:'把光谱仪检查添加到我的待办'}))
      .toEqual({kind:'todo',evidence:'把光谱仪检查添加到我的待办'})
    expect(classify({kind:'todo',evidence:'确认添加'})).toEqual({kind:'todo',evidence:'确认添加'})
  })
})
