import type { PriorityQuadrant, ScheduleModel } from '@research-agent-platform/contracts'
import { localInstant } from './personal-time.js'

const dayMs = 86_400_000
const minuteMs = 60_000
// A planning heuristic, not measured availability. Leave part of each day free
// for other work and constrain same-day capacity by actual remaining clock time.
const focusMinutesPerDay = 360

export type PriorityDeadline = { date: string; at: number; kind: 'date' | 'instant' }
export type PriorityPressure = { risk: 'none' | 'soon' | 'urgent' | 'overdue'; reason: string; urgent: boolean; stalled: boolean }
export type PressureItem = {
  id: string
  deadline: PriorityDeadline | null
  remainingMinutes: number | null
  progress: number | null
  updatedAt: number
  active: boolean
  blocked: boolean
  dependencies: string[]
}

export function dateDeadline(date: string, timeZone: string): PriorityDeadline {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  const end = localInstant({ year, month, day, hour: 23, minute: 59 }, timeZone)
  // On an unusual zone transition at 23:59, use the nearest representable
  // minute on that local day; a calendar due date includes that entire day.
  for (let offset = 0; offset < 24 * 60; offset++) {
    const minute = 23 * 60 + 59 - offset
    const at = offset === 0 ? end : localInstant({ year, month, day, hour: Math.floor(minute / 60), minute: minute % 60 }, timeZone)
    if (at !== null) return { date, at: at + minuteMs, kind: 'date' }
  }
  return { date, at: Date.UTC(year, month - 1, day + 1), kind: 'date' }
}

export function instantDeadline(instant: string, timeZone: string): PriorityDeadline {
  const at = Date.parse(instant)
  const date = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
  return { date, at, kind: 'instant' }
}

export function scheduleDeadline(schedule: ScheduleModel, timeZone: string) {
  const dates = [schedule.hardDeadline, schedule.committed].flatMap(value =>
    value?.confirmed && value.source !== 'suggestion' ? [
      value.value.kind === 'date' ? dateDeadline(value.value.date, value.value.timezone) : instantDeadline(value.value.at, timeZone),
    ] : [])
  return dates.sort((a, b) => a.at - b.at)[0] ?? null
}

export function remainingEffort(estimate: number | null, progress: number | null, baselineProgress = 0) {
  if (progress === 100) return 0
  if (estimate === null) return null
  if (progress === null || baselineProgress >= 100) return estimate
  return Math.ceil(estimate * (100 - progress) / (100 - baselineProgress))
}

function capacity(at: number, now: number) {
  const elapsed = Math.max(0, (at - now) / minuteMs)
  return elapsed <= 1440 ? Math.min(elapsed, focusMinutesPerDay) : elapsed / 1440 * focusMinutesPerDay
}

const neutral: PriorityPressure = { risk: 'none', reason: '', urgent: false, stalled: false }

// All inputs are currently visible personal planning facts. Workload counts
// due-date-ordered commitments; one task's estimate is never counted twice.
export function pressureFor(items: readonly PressureItem[], now: number) {
  const active = items.filter(item => item.active)
  const dated = active.filter(item => item.deadline !== null).sort((a, b) => a.deadline!.at - b.deadline!.at)
  const effortAt = new Map<number, number>()
  for (const item of dated) {
    const at = item.deadline!.at
    if (at > now) effortAt.set(at, (effortAt.get(at) ?? 0) + (item.remainingMinutes ?? 0))
  }
  const base = new Map<string, PriorityPressure>()
  let earlierEffort = 0
  for (const item of dated) {
    const { deadline, remainingMinutes, progress, updatedAt, blocked, id } = item
    const time = deadline!.at - now
    const close = time <= dayMs || deadline!.kind === 'date' && time <= 2 * dayMs
    const timeText = time <= dayMs ? '截止时间在一天内' : close ? '截止日期临近' : `距截止约 ${Math.ceil(time / dayMs)} 天`
    const available = capacity(deadline!.at, now)
    const availableForItem = Math.max(0, available - earlierEffort)
    // Same-deadline work competes for the same time even if this item sorts first.
    const competing = earlierEffort + Math.max(0, (effortAt.get(deadline!.at) ?? 0) - (remainingMinutes ?? 0))
    const effort = remainingMinutes ?? 0
    const congested = remainingMinutes !== null && effort > 0 && effort + competing >= available * 0.8
    const ownEffortHigh = remainingMinutes !== null && effort > 0 && effort >= availableForItem * 0.8
    const stalled = (progress === null || progress < 80) && now - updatedAt >= 7 * dayMs && time <= 7 * dayMs
    const slipping = stalled && progress !== null && progress <= 25 && time <= 5 * dayMs
    const detail = progress === 100 ? '个人进度已记录为 100%，待核对事项状态' : remainingMinutes === null ? '剩余用时未知' : `按预估${progress===null?'':'和进度'}约剩 ${Math.ceil(effort / 60 * 10) / 10} 小时`
    let reason = `${timeText}，${detail}`
    let risk: PriorityPressure['risk'] = 'none'
    if (time <= 0) { risk = 'overdue'; reason = `已超过截止时间，${detail}` }
    else if (close || ownEffortHigh || congested || slipping || blocked && time <= 3 * dayMs) {
      risk = 'urgent'
      if (blocked && time <= 3 * dayMs) reason += '，仍有阻塞或待完成依赖'
      else if (congested && competing > 0) reason += '，更早或同时截止的预计工作占用可用时间'
      else if (ownEffortHigh) reason += '，剩余工作接近估计可用时间'
      else if (slipping) reason += '，已记录的个人进度较低且近期无更新'
    } else if (time <= 3 * dayMs || stalled || remainingMinutes !== null && effort + competing >= available * 0.5) {
      risk = 'soon'
      if (stalled) reason += '，近期缺少任务或个人进度更新'
      else if (competing > 0) reason += '，需考虑同期工作量'
    } else if (remainingMinutes !== null) reason += '，当前尚有安排时间'
    base.set(id, {risk, reason: reason + '。', urgent: risk === 'urgent' || risk === 'overdue', stalled})
    if (time > 0) {
      earlierEffort += effort
      effortAt.set(deadline!.at, (effortAt.get(deadline!.at) ?? 0) - effort)
    }
  }
  for (const item of active) {
    if (!base.has(item.id)) base.set(item.id, neutral)
    if (item.blocked && !item.deadline) base.set(item.id, { risk: 'soon', reason: '存在阻塞或尚未完成的可见依赖，请核对下一步。', urgent: false, stalled: false })
  }
  // An unfinished prerequisite inherits foreseeable pressure from its visible
  // downstream work, including chains, without reading inaccessible task facts.
  for (let step = 0; step < active.length; step++) {
    let changed = false
    for (const item of active) {
      const pressure = base.get(item.id)!
      if (pressure.risk === 'none') continue
      for (const id of item.dependencies) {
        const upstream = base.get(id)
        if (!upstream || upstream.urgent || upstream.risk === 'soon' && !pressure.urgent) continue
        base.set(id, {risk: pressure.urgent ? 'urgent' : 'soon', urgent: pressure.urgent, stalled: upstream.stalled, reason: '仍有可见的后续事项等待此项，后续事项的时间压力需要关注。'})
        changed = true
      }
    }
    if (!changed) break
  }
  return base
}

export function pressureQuadrant(quadrant: PriorityQuadrant, urgent: boolean): PriorityQuadrant {
  const important = quadrant === 'urgent_important' || quadrant === 'important_not_urgent'
  return urgent ? important ? 'urgent_important' : 'urgent_not_important' : important ? 'important_not_urgent' : 'neither'
}
