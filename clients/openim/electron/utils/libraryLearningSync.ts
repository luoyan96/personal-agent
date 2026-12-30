import type { LearningLocalFile } from "../../src/types/libraryLearning";
import { learningExtractionVersion, type LearningExcerpt, type LearningFile } from "./libraryLearningFiles";

export type LearningFileCheckpoint = LearningLocalFile & {
  stamp: string;
  revision?: string;
  retryAt?: number;
  extractionVersion?: number;
};

export async function planLearningChanges(
  files: LearningFile[],
  previous: Record<string, LearningFileCheckpoint>,
  extract: (file: LearningFile) => Promise<LearningExcerpt>,
  errorMessage: (error: unknown) => string,
  signal: AbortSignal,
  force = false,
  now = Date.now,
) {
  const started = now();
  const known = new Set(files.map(({ id }) => id));
  const removeIds = Object.keys(previous).filter(id => !known.has(id) && previous[id].revision);
  const next: Record<string, LearningFileCheckpoint> = Object.fromEntries(
    Object.entries(previous).filter(([id]) => known.has(id)),
  );
  const upserts: LearningExcerpt[] = [];
  let payloadBytes = 0;
  let attempted = 0;
  let waiting = false;
  let skipped = 0;
  for (const file of files) {
    signal.throwIfAborted();
    const state = previous[file.id];
    if (state?.stamp === file.stamp && state.extractionVersion === learningExtractionVersion &&
        (state.revision || (state.status === "unreadable" && !force && (state.retryAt ?? 0) > started))) {
      if (state.status === "unreadable") skipped++;
      continue;
    }
    if (attempted >= 20 || (attempted > 0 && now() - started >= 15000) || payloadBytes > 500000) {
      waiting = true;
      // Clear an outdated excerpt promptly even if extraction must wait.
      if (state?.revision) removeIds.push(file.id);
      next[file.id] = { relativePath: file.relativePath, stamp: file.stamp, status: "waiting" };
      continue;
    }
    attempted++;
    try {
      const excerpt = await extract(file);
      signal.throwIfAborted();
      if (excerpt.revision !== state?.revision) {
        payloadBytes += Buffer.byteLength(JSON.stringify(excerpt), "utf8");
        upserts.push(excerpt);
      }
      next[file.id] = {
        relativePath: file.relativePath, stamp: file.stamp, revision: excerpt.revision,
        extractionVersion: learningExtractionVersion,
        status: excerpt.truncated ? "excerpt" : "synced",
      };
    } catch (error) {
      signal.throwIfAborted();
      if (state?.revision) removeIds.push(file.id);
      skipped++;
      next[file.id] = {
        relativePath: file.relativePath, stamp: file.stamp, status: "unreadable",
        extractionVersion: learningExtractionVersion,
        reason: errorMessage(error), retryAt: now() + 10 * 60 * 1000,
      };
    }
  }
  return { next, upserts, removeIds, waiting, unreadable: skipped };
}
