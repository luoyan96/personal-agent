import { describe, expect, it, vi } from 'vitest'
import type { AssistantProgressContext, AssistantProgressEvidence } from '../src/assistant-progress-context.js'
import { decideAssistantProgress } from '../src/assistant-progress-decision.js'
import { projectModelResult, setupAssistantProject } from './helpers/assistant-project-fixture.js'

const task: AssistantProgressEvidence = {
  ref: 'personal_task:synthetic', kind: 'personal_task', title: '补齐试跑记录', text: '试跑记录还少一项环境版本。',
  status: 'in_progress', updatedAt: '2026-12-28T09:00:00.000Z',
}
const ownerReply: AssistantProgressEvidence = {
  ref: 'private_chat:synthetic', kind: 'private_chat', text: '试跑记录先放一放，这周不要再问。',
  speaker: 'owner', updatedAt: '2026-12-29T09:59:00.000Z',
}
const project: AssistantProgressEvidence = {
  ref: 'team_project:synthetic', kind: 'team_project', title: '复现实验方案',
  status: 'empty_project', updatedAt: '2026-12-29T09:00:00.000Z',
}
const context = (evidence: AssistantProgressEvidence[] = [task]): AssistantProgressContext => ({
  now: '2026-12-29T10:00:00.000Z', evidence, fingerprint: 'synthetic-context',
})
const message = {
  kind: 'message', text: '试跑记录还少一项环境版本，可以先补这一项。',
  anchor: '试跑记录', evidenceRef: task.ref, nextCheckAt: null,
}
const response = (value: unknown) => projectModelResult(JSON.stringify(value))

describe('model-decided assistant progress', () => {
  it('uses the personal default model and exposes only a single grounded decision', async () => {
    const t = await setupAssistantProject()
    const timing = {
      timeZone: 'Asia/Shanghai', quietHours: { start: '22:00', end: '07:00' },
      previousNextCheckAt: '2026-12-30T01:00:00.000Z',
    }
    const result = await decideAssistantProgress(t.db, t.config, t.s.c.actor, context(), async (input, _signal, credential) => {
      expect(credential.apiKey).toBe('synthetic-project-only')
      expect(input).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash', timeoutMs: 20_000 })
      expect(input).not.toHaveProperty('ownerReadSchema')
      expect(input).not.toHaveProperty('nativeTools')
      expect(JSON.parse(input.prompt)).toEqual({ now: context().now, timing, evidence: [task] })
      return projectModelResult('```json\n' + JSON.stringify(message) + '\n```')
    }, undefined, timing)
    expect(result).toEqual({ kind: 'message', text: message.text, evidenceRef: task.ref, nextCheckAt: null })
  })

  it('accepts model-chosen silence and scheduling even without an explicit tracking mandate', async () => {
    const t = await setupAssistantProject()
    const run = (value: unknown, evidence: AssistantProgressEvidence[] = [task]) =>
      decideAssistantProgress(t.db, t.config, t.s.c.actor, context(evidence), async input => {
        expect(JSON.parse(input.prompt).evidence).toEqual(evidence)
        expect(input.system).toContain('无需用户事先要求跟进')
        expect(input.system).toContain('用户同一问题未回应')
        return response(value)
      })
    expect(await run({ kind: 'silence' }, [task, ownerReply])).toEqual({ kind: 'silence' })
    const nextCheckAt = '2026-12-30T09:00:00+08:00'
    expect(await run({ kind: 'defer', nextCheckAt })).toEqual({ kind: 'defer', nextCheckAt: '2026-12-30T01:00:00.000Z' })
    expect(await run({ ...message, nextCheckAt })).toEqual({
      kind: 'message', text: message.text, evidenceRef: task.ref, nextCheckAt: '2026-12-30T01:00:00.000Z',
    })
    const text = '复现实验方案可以先列一项最小跑通目标。'
    expect(await run({ ...message, evidenceRef: project.ref, text, anchor: project.title }, [project]))
      .toEqual({ kind: 'message', text, evidenceRef: project.ref, nextCheckAt: null })
  })

  it('rejects unprovided or assistant-authored evidence, invalid schedules and action instructions', async () => {
    const t = await setupAssistantProject()
    const assistantReply: AssistantProgressEvidence = { ...ownerReply, ref: 'private_chat:assistant', speaker: 'assistant' }
    const closedThread: AssistantProgressEvidence = { ...ownerReply, status: 'context' }
    const evidence = context([task, assistantReply, closedThread])
    const run = (value: unknown) => decideAssistantProgress(t.db, t.config, t.s.c.actor, evidence, async () => response(value))
    const invalid = { kind: 'unavailable', reason: 'invalid_output' }
    const unsupported = [
      { ...message, evidenceRef: 'inaccessible-task' },
      { ...message, evidenceRef: assistantReply.ref },
      { ...message, evidenceRef: closedThread.ref },
      { ...message, anchor: '不存在的依据' },
      { ...message, text: '其他还好吗？' },
      { ...message, text: '试跑记录见 https://example.com。' },
      { ...message, actions: [{ kind: 'assign_task' }] },
      { ...message, nextCheckAt: context().now },
      { kind: 'defer', nextCheckAt: '2026-12-30T09:00:00' },
      { kind: 'defer', nextCheckAt: '2027-03-01T09:00:00Z' },
    ]
    for (const value of unsupported) expect(await run(value)).toEqual(invalid)
    expect(await decideAssistantProgress(t.db, t.config, t.s.c.actor, evidence, async () =>
      projectModelResult('Here is my answer: ' + JSON.stringify(message)))).toEqual(invalid)
  })

  it('suppresses repeated delivery text despite punctuation changes', async () => {
    const t = await setupAssistantProject()
    const outreach: AssistantProgressEvidence = {
      ref: 'outreach:synthetic', kind: 'outreach', text: message.text.replace('。', '！'),
      subjectRefs: [task.ref], updatedAt: task.updatedAt,
    }
    expect(await decideAssistantProgress(t.db, t.config, t.s.c.actor, context([task, outreach]), async () => response(message)))
      .toEqual({ kind: 'silence' })
  })

  it('distinguishes no evidence, unavailable model, provider errors and hard timeouts', async () => {
    const t = await setupAssistantProject()
    const model = vi.fn(async () => response(message))
    expect(await decideAssistantProgress(t.db, t.config, t.s.c.actor, context([]), model)).toEqual({ kind: 'silence' })
    expect(await decideAssistantProgress(t.db, { ...t.config, aiEnabled: false }, t.s.c.actor, context(), model))
      .toEqual({ kind: 'unavailable', reason: 'model_unavailable' })
    expect(model).not.toHaveBeenCalled()
    expect(await decideAssistantProgress(t.db, t.config, t.s.c.actor, context(), async () => {
      throw new Error('synthetic provider error')
    })).toEqual({ kind: 'unavailable', reason: 'model_error' })
    const hangingModel = vi.fn(async () => new Promise<never>(() => {}))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pending = decideAssistantProgress(t.db, t.config, t.s.c.actor, context(), hangingModel)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await pending).toEqual({ kind: 'unavailable', reason: 'model_timeout' })
      expect(hangingModel).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it('preserves changed evidence, linked work and applicable rules when the input is full', async () => {
    const t = await setupAssistantProject()
    const linked = { ...task, ref: 'p_linked', kind: 'team_task', title: '环境版本' } as const
    const changed = { ...task, relatedTaskRefs: [linked.ref] }
    const noise = Array.from({ length: 60 }, (_, i): AssistantProgressEvidence => ({ ...task, ref: `p_other_${i}`,
      text: '与本事项无关的其他近况'.repeat(28) }))
    const source = { ...context([...noise, linked, changed]), rules: { text: '必须保留本项目适用的审核要求。'.repeat(20), versions: ['synthetic@1'] } }
    const eligible = source.evidence.map(item => item.ref)
    const result = await decideAssistantProgress(t.db, t.config, t.s.c.actor, source, async input => {
      const parsed = JSON.parse(input.prompt)
      expect(Buffer.byteLength(input.system + input.prompt)).toBeLessThanOrEqual(32 * 1024)
      expect(input.system).toContain(source.rules.text)
      expect(parsed.evidence.length).toBeLessThan(source.evidence.length)
      expect(parsed.evidence).toEqual(expect.arrayContaining([changed, linked]))
      expect(parsed.review).toMatchObject({ changes: [{ evidenceRef: changed.ref }] })
      expect(parsed.review.availableRefs).toContain(changed.ref)
      return response(message)
    }, undefined, undefined, { cause: 'change', changes: [{ kind: 'dependency_clear', evidenceRef: changed.ref, occurredAt: source.now }],
      waits: [], availableRefs: eligible, contactableRefs: eligible })
    expect(result).toMatchObject({ kind: 'message', evidenceRef: changed.ref })
  })

  it('allows two grounded updates in one message and retries a mixed repeated and fresh proposal', async () => {
    const t = await setupAssistantProject()
    const next = { ...task, kind: 'team_task', ref: 'p_next', projectTitle: '复现实验方案', title: '新到校验表' } as const
    const first = { ...task, kind: 'team_task', projectTitle: next.projectTitle } as const
    const combined = { ...message, text: '试跑记录可补上环境版本，新到校验表可一起核对。',
      relatedEvidence: [{ evidenceRef: next.ref, anchor: next.title }] }
    const availableRefs = [first.ref, next.ref]
    const run = (contactableRefs: string[]) => decideAssistantProgress(t.db, t.config, t.s.c.actor, context([first, next]), async () =>
      response(combined), undefined, undefined, { cause: 'change', changes: [], waits: [], availableRefs, contactableRefs })
    expect(await run(availableRefs)).toMatchObject({ kind: 'message', relatedEvidence: combined.relatedEvidence })
    expect(await run([next.ref])).toEqual({ kind: 'unavailable', reason: 'invalid_output' })
  })
})
