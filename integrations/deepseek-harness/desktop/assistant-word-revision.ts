import { assistantWordIssueSeverity, assistantWordReviewSeverities,
  type AssistantWordIssueSeverity, type AssistantWordReviewIssue, type AssistantWordReviewRecord } from './assistant-word-review';

export const assistantWordRevisionTimeMs = 8 * 60_000;
export const assistantWordReviewCostUnits = 960_000;
export const assistantWordReviewOutputTokens = 6144;

export type AssistantWordReviewStop = 'time_limit' | 'cost_limit' | 'no_improvement' | 'revision_limit' | 'review_unavailable' | 'draft_render';
export type AssistantWordReviewRun = {
  requestId: string;
  startedAt: number;
  costUnits: number;
  stop?: AssistantWordReviewStop;
  message?: string;
};
export type AssistantWordDraftRecovery = {
  filename: string;
  canceled?: true;
  stopMessage?: string;
  recommendedVersion?: number;
  versions?: {
    version: number;
    filename: string;
    changedParts?: number[];
    issueDifference?: { added: number; cleared: number };
    issueCounts?: Record<AssistantWordIssueSeverity, number>;
    review: 'complete' | 'partial' | 'unavailable';
    issues: Pick<AssistantWordReviewIssue, 'part' | 'correction'>[];
  }[];
};

export const assistantWordReviewStopText: Record<AssistantWordReviewStop, string> = {
  time_limit: '已达到自动审改的时间上限。',
  cost_limit: '已达到独立审稿的模型用量上限。',
  no_improvement: '连续两版的完整审稿结果均未优于已保留的草稿，已停止自动返工。',
  revision_limit: '已达到自动返工的范围或轮数上限。',
  review_unavailable: '未取得可核实的完整审稿结果。',
  draft_render: '本轮 Word 草稿未能生成或保存。',
};

export function assistantWordReviewRunStop(run: AssistantWordReviewRun | undefined, now: number, costUnits = 0) {
  if (!run) return;
  if (run.stop) return run.stop;
  if (now >= run.startedAt + assistantWordRevisionTimeMs) return 'time_limit' as const;
  if (run.costUnits >= assistantWordReviewCostUnits || run.costUnits + costUnits > assistantWordReviewCostUnits) return 'cost_limit' as const;
}

function issueKey({ part, area, correction }: AssistantWordReviewIssue) {
  return JSON.stringify([part, area, correction.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '')]);
}

export function assistantWordIssueDifference(prior: readonly AssistantWordReviewIssue[], current: readonly AssistantWordReviewIssue[]) {
  const before = new Set(prior.map(issueKey));
  const after = new Set(current.map(issueKey));
  return {
    added: [...after].filter(issue => !before.has(issue)).length,
    cleared: [...before].filter(issue => !after.has(issue)).length,
  };
}

export function assistantWordIssueCounts(issues: readonly AssistantWordReviewIssue[]) {
  const unique = new Map<string, number>();
  for (const issue of issues) {
    const key = issueKey(issue);
    const priority = assistantWordReviewSeverities.indexOf(assistantWordIssueSeverity(issue));
    unique.set(key, Math.min(priority, unique.get(key) ?? priority));
  }
  const counts: Record<AssistantWordIssueSeverity, number> = { factual: 0, required: 0, editorial: 0 };
  for (const priority of unique.values()) counts[assistantWordReviewSeverities[priority]!]++;
  return counts;
}

export function assistantWordChangedParts(previous: readonly string[], current: readonly string[]) {
  return Array.from({ length: Math.max(previous.length, current.length) }, (_, index) => index + 1)
    .filter(part => previous[part - 1] !== current[part - 1]);
}

export function completeAssistantWordReview(entry: AssistantWordReviewRecord) {
  return entry.result !== 'unavailable' && !!entry.report && !entry.report.partial && Array.isArray(entry.report.issues);
}

export function comparableAssistantWordReviews(a: AssistantWordReviewRecord, b: AssistantWordReviewRecord) {
  return a.evidence === b.evidence && a.model === b.model && a.rulesFingerprint === b.rulesFingerprint;
}

export function assistantWordRevisionProgress(entries: readonly AssistantWordReviewRecord[]) {
  const complete = entries.filter(completeAssistantWordReview);
  const latest = complete.at(-1);
  let best: AssistantWordReviewRecord | undefined;
  let bestCounts: ReturnType<typeof assistantWordIssueCounts> | undefined;
  let withoutImprovement = 0;
  if (!latest) return { best, withoutImprovement };

  // A malformed, partial or repeated review isn't another version. Compare only
  // complete findings made with the same inputs and rules as the latest review.
  const versions: AssistantWordReviewRecord[] = [];
  for (const entry of complete.filter(entry => comparableAssistantWordReviews(entry, latest))) {
    const previous = versions.at(-1);
    if (previous?.draft === entry.draft && previous.draftVersion === entry.draftVersion) versions[versions.length - 1] = entry;
    else versions.push(entry);
  }
  for (const entry of versions) {
    const counts = assistantWordIssueCounts(entry.report!.issues);
    const firstChange = assistantWordReviewSeverities.find(severity => counts[severity] !== bestCounts?.[severity]);
    if (!bestCounts || firstChange && counts[firstChange] < bestCounts[firstChange]) {
      best = entry;
      bestCounts = counts;
      withoutImprovement = 0;
    } else {
      withoutImprovement++;
    }
  }
  return { best, withoutImprovement };
}
