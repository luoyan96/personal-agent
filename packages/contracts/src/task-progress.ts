import { z } from 'zod'
import { Id, Instant, Title, Version } from './models.js'

export const TaskReference = z.strictObject({ label: Title.trim().min(1), url: z.url({ protocol: /^https?$/ }).max(2048).refine(value => { try { const url=new URL(value);return !url.username&&!url.password } catch { return false } }, 'URL credentials are not permitted') })
export const TaskProgressInput = z.strictObject({ text: z.string().trim().min(1).max(8000), references: z.array(TaskReference).max(20).optional() })
export const TaskProgressEntry = z.strictObject({
  id: Id, taskId: Id, authorId: Id, authorName: Title, text: TaskProgressInput.shape.text,
  references: z.array(TaskReference).max(20), version: Version, createdAt: Instant, updatedAt: Instant, canEdit: z.boolean(),
})
export type TaskProgressEntry = z.infer<typeof TaskProgressEntry>
export type TaskProgressInput = z.infer<typeof TaskProgressInput>
export const TaskProgressList = z.strictObject({ progressEntries: z.array(TaskProgressEntry).max(200), canRecordProgress: z.boolean() })
export const PersonalTodoPlanItem = z.strictObject({ id: Id, text: z.string().trim().min(1).max(8000), completed: z.boolean(), dueDate: z.iso.date().nullable() })
export const PersonalTodoPlan = z.array(PersonalTodoPlanItem).max(100).refine(items => new Set(items.map(item => item.id)).size === items.length, 'Plan item IDs must be unique')
export type PersonalTodoPlanItem = z.infer<typeof PersonalTodoPlanItem>
export type TaskReference = z.infer<typeof TaskReference>
