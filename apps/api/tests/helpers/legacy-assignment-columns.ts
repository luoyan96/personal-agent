/** The pre-063 upgrade fixtures predate the role added to assignments in 063. */
export function legacyColumns(table: string) {
  return table === 'assignments'
    ? 'id,task_id,member_id,kind,status,version,document,offer_scope,offer_schedule'
    : '*'
}
