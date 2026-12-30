import type { TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";

/** Retain the exact task view without accepting another task or an external route. */
export function taskWorkbenchReturn(path: unknown, target: TaskTarget) {
  if (typeof path !== "string" || !path.startsWith("/workbench?") || path.includes("#")) return;
  const params = new URLSearchParams(path.slice("/workbench?".length));
  if (params.get("task") !== target.taskId || (params.get("taskKind") || "personal") !== target.kind) return;
  return `/workbench?${params}`;
}

export function taskDeliveryRoute(path: string) {
  const params = new URLSearchParams(path.slice("/workbench?".length));
  params.set("delivery", "1");
  return `/workbench?${params}`;
}
