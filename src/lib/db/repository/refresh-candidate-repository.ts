import { randomUUID } from "node:crypto";
import { and, asc, count, eq, max, min, sql } from "drizzle-orm";
import { SOURCE_IDS, type SourceId } from "@/lib/news/registry";
import { db } from "../index";
import { refreshJobBatches, refreshJobCandidates, refreshJobs, refreshJobSources } from "../schema";
import { DEFAULT_BATCH_SIZE, hashToken, isRetryableBusyError } from "./refresh-repository-utils";

export type CandidateStatus = "pending" | "batched" | "saved" | "failed";
export type CandidateBatchStatus =
  | "pending"
  | "running"
  | "result_ready"
  | "saved"
  | "failed"
  | "unknown";
export type RefreshJobCandidate = typeof refreshJobCandidates.$inferSelect;
export type RefreshJobCandidateBatch = typeof refreshJobBatches.$inferSelect;

export interface RefreshArticleProgress {
  candidateTotal: number;
  savedCount: number;
  failedCount: number;
  collectionComplete: boolean;
}

export interface RefreshCandidateInput {
  sourceId: SourceId;
  /** Payload remains in the DB; Workflow events should carry candidate IDs only. */
  payload: Record<string, unknown>;
  contentHash: string;
  scoringSignature: string;
}

const CANDIDATE_STAGE_BUSY_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800] as const;

export interface PendingCandidateSignatureSummary {
  scoringSignature: string;
  candidateCount: number;
  firstOrdinal: number;
}

/** Summarize pending rows without loading their persisted article payloads. */
export async function summarizePendingCandidateSignatures(
  jobId: string,
  executionToken: string,
): Promise<PendingCandidateSignatureSummary[]> {
  const [job] = await db.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
  if (!job || job.ownerTokenHash !== hashToken(executionToken))
    throw new Error("refresh_job_not_owned");
  const rows = await db
    .select({
      scoringSignature: refreshJobCandidates.scoringSignature,
      candidateCount: count(),
      firstOrdinal: min(refreshJobCandidates.ordinal),
    })
    .from(refreshJobCandidates)
    .where(and(eq(refreshJobCandidates.jobId, jobId), eq(refreshJobCandidates.status, "pending")))
    .groupBy(refreshJobCandidates.scoringSignature)
    .orderBy(min(refreshJobCandidates.ordinal));
  return rows.map((row) => ({
    scoringSignature: row.scoringSignature,
    candidateCount: row.candidateCount,
    firstOrdinal: row.firstOrdinal ?? 0,
  }));
}

/** Counts normalized, deduplicated candidates without loading their article payloads. */
export async function getRefreshArticleProgress(
  jobId: string,
): Promise<RefreshArticleProgress | null> {
  const [job] = await db
    .select({ status: refreshJobs.status })
    .from(refreshJobs)
    .where(eq(refreshJobs.id, jobId));
  if (!job) return null;

  const [candidateCounts] = await db
    .select({
      candidateTotal: count(),
      savedCount: sql<number>`coalesce(sum(case when ${refreshJobCandidates.status} = 'saved' then 1 else 0 end), 0)`,
      failedCount: sql<number>`coalesce(sum(case when ${refreshJobCandidates.status} = 'failed' then 1 else 0 end), 0)`,
    })
    .from(refreshJobCandidates)
    .where(eq(refreshJobCandidates.jobId, jobId));
  const [sourceCounts] = await db
    .select({
      sourceTotal: count(),
      terminalCount: sql<number>`coalesce(sum(case when ${refreshJobSources.status} in ('saved', 'invalidated', 'failed') then 1 else 0 end), 0)`,
    })
    .from(refreshJobSources)
    .where(eq(refreshJobSources.jobId, jobId));

  return {
    candidateTotal: candidateCounts?.candidateTotal ?? 0,
    savedCount: candidateCounts?.savedCount ?? 0,
    failedCount: candidateCounts?.failedCount ?? 0,
    collectionComplete:
      (sourceCounts?.sourceTotal ?? 0) === 0
        ? ["completed", "partial", "failed"].includes(job.status)
        : sourceCounts?.terminalCount === sourceCounts?.sourceTotal,
  };
}

function canonicalizeUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("candidate_url_required");
  try {
    return new URL(value).href.toLowerCase();
  } catch {
    throw new Error("candidate_url_invalid");
  }
}

function stableSources(ids: string[]): SourceId[] {
  const knownSources = new Set(ids);
  return SOURCE_IDS.filter((sourceId) => knownSources.has(sourceId));
}

function sourcePriority(sourceId: string): number {
  const index = SOURCE_IDS.indexOf(sourceId as SourceId);
  return index < 0 ? Number.MAX_SAFE_INTEGER : index;
}

function emitCandidateStageMetric(event: Record<string, string | number>): void {
  try {
    console.info("[aggregate-collection-stage-metric]", JSON.stringify(event));
  } catch {
    // Observability must never affect candidate writes or source checkpoints.
  }
}

/** Persist selected candidates. Repeated source collection is idempotent by normalized URL. */
export async function stageRefreshCandidates(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  candidates: RefreshCandidateInput[],
  sourceCheckpoint: { sourceAttemptCount: number; resultCount?: number; savedAt?: string },
  candidateDb: typeof db = db,
): Promise<{ inserted: number; merged: number }> {
  if (!SOURCE_IDS.includes(sourceId)) throw new Error("candidate_source_invalid");
  if (candidates.length > DEFAULT_BATCH_SIZE) throw new Error("candidate_source_budget_exceeded");
  const now = sourceCheckpoint?.savedAt ?? new Date().toISOString();
  const stageStartedAt = performance.now();
  let existingCandidateReads = 0;
  let maxOrdinalReads = 0;
  let existingCandidateCount = 0;
  let inserted = 0;
  let merged = 0;
  const emitStageMetric = (outcome: "succeeded" | "failed") => {
    emitCandidateStageMetric({
      jobId,
      sourceId,
      sourceAttemptCount: sourceCheckpoint.sourceAttemptCount,
      candidateCount: candidates.length,
      existingCandidateCount,
      inserted,
      merged,
      // These count successful Drizzle read calls, not driver-level SQL events.
      existingCandidateReads,
      maxOrdinalReads,
      outcome,
      durationMs: Math.round((performance.now() - stageStartedAt) * 100) / 100,
    });
  };

  try {
    let result: { inserted: number; merged: number; existingCandidateCount: number };
    for (let retry = 0; ; retry++) {
      try {
        result = await candidateDb.transaction(
          async (tx) => {
            let transactionInserted = 0;
            let transactionMerged = 0;
            const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
            if (!job || job.ownerTokenHash !== hashToken(executionToken))
              throw new Error("refresh_job_not_owned");
            if (job.status !== "running") throw new Error("refresh_job_not_active");

            const [sourceAttempt] = await tx
              .select({
                status: refreshJobSources.status,
                attemptCount: refreshJobSources.attemptCount,
              })
              .from(refreshJobSources)
              .where(
                and(
                  eq(refreshJobSources.jobId, jobId),
                  eq(refreshJobSources.sourceId, sourceId),
                  eq(refreshJobSources.status, "executing"),
                  eq(refreshJobSources.attemptCount, sourceCheckpoint.sourceAttemptCount),
                ),
              );
            if (!sourceAttempt) throw new Error("refresh_source_attempt_fenced");

            if (sourceCheckpoint.resultCount !== undefined) {
              const checkpoint = await tx
                .update(refreshJobSources)
                .set({
                  status: "saved",
                  resultCount: sourceCheckpoint.resultCount,
                  errorCode: null,
                  savedAt: now,
                  completedAt: now,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(refreshJobSources.jobId, jobId),
                    eq(refreshJobSources.sourceId, sourceId),
                    eq(refreshJobSources.status, "executing"),
                    eq(refreshJobSources.attemptCount, sourceCheckpoint.sourceAttemptCount),
                    sql`${refreshJobSources.adapterStartedAt} IS NOT NULL`,
                  ),
                )
                .returning({ sourceId: refreshJobSources.sourceId });
              if (checkpoint.length !== 1) throw new Error("refresh_source_checkpoint_rejected");
              await tx
                .update(refreshJobs)
                .set({
                  currentSourceId: sourceId,
                  revision: sql`${refreshJobs.revision} + 1`,
                  updatedAt: now,
                })
                .where(eq(refreshJobs.id, jobId));
            }

            const existingRows = await tx
              .select({
                id: refreshJobCandidates.id,
                normalizedUrl: refreshJobCandidates.normalizedUrl,
                sourceIdsJson: refreshJobCandidates.sourceIdsJson,
                status: refreshJobCandidates.status,
                representativeSourceId: refreshJobCandidates.representativeSourceId,
              })
              .from(refreshJobCandidates)
              .where(eq(refreshJobCandidates.jobId, jobId));
            existingCandidateReads++;
            existingCandidateCount = existingRows.length;
            const candidatesByUrl = new Map(
              existingRows.map((row) => [
                row.normalizedUrl,
                {
                  ...row,
                  sourceIds: stableSources(JSON.parse(row.sourceIdsJson) as string[]),
                },
              ]),
            );
            const incomingUrls = new Set<string>();
            for (const input of candidates) {
              if (input.sourceId !== sourceId) throw new Error("candidate_source_mismatch");
              incomingUrls.add(canonicalizeUrl(input.payload.url));
            }
            const sourceCount = existingRows.filter((row) =>
              candidatesByUrl.get(row.normalizedUrl)?.sourceIds.includes(sourceId),
            ).length;
            const additions = [...incomingUrls].filter(
              (url) => !candidatesByUrl.get(url)?.sourceIds.includes(sourceId),
            ).length;
            if (sourceCount + additions > DEFAULT_BATCH_SIZE)
              throw new Error("candidate_source_budget_exceeded");

            const [{ maxOrdinal: existingMaxOrdinal }] = await tx
              .select({ maxOrdinal: max(refreshJobCandidates.ordinal) })
              .from(refreshJobCandidates)
              .where(eq(refreshJobCandidates.jobId, jobId));
            maxOrdinalReads++;
            let nextOrdinal = (existingMaxOrdinal ?? -1) + 1;
            for (const input of candidates) {
              if (input.sourceId !== sourceId) throw new Error("candidate_source_mismatch");
              const normalizedUrl = canonicalizeUrl(input.payload.url);
              const row = candidatesByUrl.get(normalizedUrl);
              if (row) {
                const sourceIds = stableSources([...row.sourceIds, sourceId]);
                const useIncoming =
                  row.status === "pending" &&
                  sourcePriority(sourceId) < sourcePriority(row.representativeSourceId);
                await tx
                  .update(refreshJobCandidates)
                  .set({
                    sourceIdsJson: JSON.stringify(sourceIds),
                    ...(useIncoming
                      ? {
                          payloadJson: JSON.stringify(input.payload),
                          contentHash: input.contentHash,
                          scoringSignature: input.scoringSignature,
                          representativeSourceId: sourceId,
                        }
                      : {}),
                    updatedAt: now,
                  })
                  .where(eq(refreshJobCandidates.id, row.id));
                candidatesByUrl.set(normalizedUrl, {
                  ...row,
                  sourceIds,
                  ...(useIncoming ? { representativeSourceId: sourceId } : {}),
                });
                transactionMerged++;
                continue;
              }

              // Ordinals are globally stable within a job and only used to freeze batch order.
              const ordinal = nextOrdinal++;
              const id = randomUUID();
              await tx.insert(refreshJobCandidates).values({
                id,
                jobId,
                normalizedUrl,
                payloadJson: JSON.stringify(input.payload),
                contentHash: input.contentHash,
                scoringSignature: input.scoringSignature,
                representativeSourceId: sourceId,
                sourceIdsJson: JSON.stringify([sourceId]),
                ordinal,
                status: "pending",
                createdAt: now,
                updatedAt: now,
              });
              candidatesByUrl.set(normalizedUrl, {
                id,
                normalizedUrl,
                sourceIdsJson: JSON.stringify([sourceId]),
                sourceIds: [sourceId],
                status: "pending",
                representativeSourceId: sourceId,
              });
              transactionInserted++;
            }
            return {
              inserted: transactionInserted,
              merged: transactionMerged,
              existingCandidateCount,
            };
          },
          { behavior: "immediate" },
        );
        break;
      } catch (error) {
        const delayMs = CANDIDATE_STAGE_BUSY_RETRY_DELAYS_MS[retry];
        if (delayMs === undefined || !isRetryableBusyError(error)) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    }
    inserted = result.inserted;
    merged = result.merged;
    existingCandidateCount = result.existingCandidateCount;
    emitStageMetric("succeeded");
    return { inserted, merged };
  } catch (error) {
    emitStageMetric("failed");
    throw error;
  }
}

export {
  freezeNextCandidateBatch,
  claimCandidateBatch,
  deferCandidateBatchForRateLimit,
  getCandidateBatch,
  getBatchCandidates,
  storeCandidateBatchResult,
  markCandidateBatchSaved,
  markCandidateBatchFailed,
  retryFailedCandidateBatch,
  markCandidateBatchUnknown,
  recoverUnknownCandidateBatch,
} from "./refresh-batch-repository";

export async function listCandidateBatches(
  jobId: string,
  executionToken: string,
): Promise<RefreshJobCandidateBatch[]> {
  const [job] = await db.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
  if (!job || job.ownerTokenHash !== hashToken(executionToken))
    throw new Error("refresh_job_not_owned");
  return db
    .select()
    .from(refreshJobBatches)
    .where(eq(refreshJobBatches.jobId, jobId))
    .orderBy(asc(refreshJobBatches.ordinal));
}

export async function listRefreshJobCandidates(
  jobId: string,
  executionToken: string,
  statuses?: CandidateStatus[],
): Promise<RefreshJobCandidate[]> {
  const [job] = await db.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
  if (!job || job.ownerTokenHash !== hashToken(executionToken))
    throw new Error("refresh_job_not_owned");
  const rows = await db
    .select()
    .from(refreshJobCandidates)
    .where(eq(refreshJobCandidates.jobId, jobId))
    .orderBy(asc(refreshJobCandidates.ordinal));
  return statuses ? rows.filter((row) => statuses.includes(row.status)) : rows;
}
