/** Existing strict readers receive the established response shape until they opt in. */
export function taskProgressProjection(name: string, value: unknown, modern: boolean): unknown {
  if (modern || !['task','personalWorkTask','createPersonalTodo','updatePersonalTodo','completePersonalTodo','reopenPersonalTodo','cancelPersonalWorkTask'].includes(name)) return value
  const result=value as {data:Record<string,unknown>}
  const {progressEntries,canRecordProgress,planItems,references,...data}=result.data
  return {...result,data}
}
