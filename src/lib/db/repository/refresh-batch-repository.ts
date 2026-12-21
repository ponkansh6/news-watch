import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import { db } from "../index";
import { refreshJobBatches, refreshJobCandidates, refreshJobs } from "../schema";
import {
  DEFAULT_BATCH_SIZE,
  hashToken,
  isRetryableBusyError,
  sanitizeErrorCode,
} from "./refresh-repository-utils";
import type {
  CandidateBatchStatus,
  RefreshJobCandidate,
  RefreshJobCandidateBatch,
} from "./refresh-candidate-repository";

const BATCH_WRITE_BUSY_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;

async function withBatchWriteBusyRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const delay = BATCH_WRITE_BUSY_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isRetryableBusyError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** Freeze exactly 50 pending candidates, or the final 1–49 when flushTail is true. */
export async function freezeNextCandidateBatch(
  jobId: string,
  executionToken: string,
  scoringSignature: string,
  flushTail = false,
): Promise<RefreshJobCandidateBatch | null> {
  return withBatchWriteBusyRetry(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== hashToken(executionToken))
        throw new Error("refresh_job_not_owned");
      if (job.status !== "running") throw new Error("refresh_job_not_active");

      const pending = await tx
        .select({ id: refreshJobCandidates.id, ordinal: refreshJobCandidates.ordinal })
        .from(refreshJobCandidates)
        .where(
          and(
            eq(refreshJobCandidates.jobId, jobId),
            eq(refreshJobCandidates.status, "pending"),
            eq(refreshJobCandidates.scoringSignature, scoringSignature),
          ),
        )
        .orderBy(asc(refreshJobCandidates.ordinal))
        .limit(DEFAULT_BATCH_SIZE);
      if (pending.length < DEFAULT_BATCH_SIZE && (!flushTail || pending.length === 0)) return null;
      const selected = pending.slice(0, DEFAULT_BATCH_SIZE);

      const [batchOrdinal] = await tx
        .select({ ordinal: max(refreshJobBatches.ordinal) })
        .from(refreshJobBatches)
        .where(eq(refreshJobBatches.jobId, jobId));
      const ordinal = (batchOrdinal?.ordinal ?? -1) + 1;
      const now = new Date().toISOString();
      const batch = {
        id: randomUUID(),
        jobId,
        ordinal,
        candidateIdsJson: JSON.stringify(selected.map((candidate) => candidate.id)),
        scoringSignature,
        status: "pending" as const,
        resultJson: null,
        attemptCount: 0,
        errorCode: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      await tx.insert(refreshJobBatches).values(batch);
      const selectedIds = selected.map((candidate) => candidate.id);
      const changed = await tx
        .update(refreshJobCandidates)
        .set({ status: "batched", batchId: batch.id, updatedAt: now })
        .where(
          and(
            inArray(refreshJobCandidates.id, selectedIds),
            eq(refreshJobCandidates.jobId, jobId),
            eq(refreshJobCandidates.scoringSignature, scoringSignature),
            eq(refreshJobCandidates.status, "pending"),
          ),
        )
        .returning({ id: refreshJobCandidates.id });
      if (
        changed.length !== selectedIds.length ||
        new Set(changed.map((row) => row.id)).size !== selectedIds.length ||
        selectedIds.some((id) => !changed.some((row) => row.id === id))
      ) {
        throw new Error("candidate_batch_membership_update_mismatch");
      }
      return batch;
    }),
  );
}

/** A batch is claimed once; running batches are never silently reclaimed after a crash. */
export async function claimCandidateBatch(
  jobId: string,
  executionToken: string,
  batchId: string,
): Promise<RefreshJobCandidateBatch | null> {
  return withBatchWriteBusyRetry(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== hashToken(executionToken))
        throw new Error("refresh_job_not_owned");
      if (job.status !== "running") throw new Error("refresh_job_not_active");
      const changed = await tx
        .update(refreshJobBatches)
        .set({
          status: "running",
          attemptCount: sql`${refreshJobBatches.attemptCount} + 1`,
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(refreshJobBatches.id, batchId),
            eq(refreshJobBatches.jobId, jobId),
            eq(refreshJobBatches.status, "pending"),
          ),
        )
        .returning();
      return changed[0] ?? null;
    }),
  );
}

/** Return a claimed batch to pending when the shared rate limiter refused before HTTP. */
export async function deferCandidateBatchForRateLimit(
  jobId: string,
  executionToken: string,
  batchId: string,
  consumedAttempt: boolean,
): Promise<boolean> {
  return withBatchWriteBusyRetry(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== hashToken(executionToken))
        throw new Error("refresh_job_not_owned");
      if (job.status !== "running") throw new Error("refresh_job_not_active");
      const changed = await tx
        .update(refreshJobBatches)
        .set({
          status: "pending",
          attemptCount: consumedAttempt
            ? refreshJobBatches.attemptCount
            : sql`max(${refreshJobBatches.attemptCount} - 1, 0)`,
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(refreshJobBatches.id, batchId),
            eq(refreshJobBatches.jobId, jobId),
            eq(refreshJobBatches.status, "running"),
          ),
        )
        .returning({ id: refreshJobBatches.id });
      return changed.length === 1;
    }),
  );
}

export async function getCandidateBatch(
  jobId: string,
  executionToken: string,
  batchId: string,
): Promise<RefreshJobCandidateBatch | null> {
  const [job] = await db.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
  if (!job || job.ownerTokenHash !== hashToken(executionToken))
    throw new Error("refresh_job_not_owned");
  const [row] = await db
    .select()
    .from(refreshJobBatches)
    .where(and(eq(refreshJobBatches.id, batchId), eq(refreshJobBatches.jobId, jobId)));
  return row ?? null;
}

export async function getBatchCandidates(
  jobId: string,
  executionToken: string,
  batchId: string,
): Promise<RefreshJobCandidate[]> {
  const batch = await getCandidateBatch(jobId, executionToken, batchId);
  if (!batch) return [];
  const ids = JSON.parse(batch.candidateIdsJson) as string[];
  if (!ids.length) return [];
  const rows = await db
    .select()
    .from(refreshJobCandidates)
    .where(eq(refreshJobCandidates.batchId, batchId));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter((row): row is RefreshJobCandidate => Boolean(row));
}

/** Persist the validated response before article upserts, so replay can finish without re-calling Gemini. */
export async function storeCandidateBatchResult(
  jobId: string,
  executionToken: string,
  batchId: string,
  resultByCandidateId: Record<string, unknown>,
  expectedAttemptCount: number,
): Promise<boolean> {
  return withBatchWriteBusyRetry(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== hashToken(executionToken))
        throw new Error("refresh_job_not_owned");
      if (job.status !== "running") throw new Error("refresh_job_not_active");
      const [batch] = await tx
        .select()
        .from(refreshJobBatches)
        .where(and(eq(refreshJobBatches.id, batchId), eq(refreshJobBatches.jobId, jobId)));
      if (!batch || batch.status !== "running" || batch.attemptCount !== expectedAttemptCount)
        return false;
      const ids = JSON.parse(batch.candidateIdsJson) as string[];
      if (
        ids.length !== Object.keys(resultByCandidateId).length ||
        ids.some((id) => !(id in resultByCandidateId))
      ) {
        throw new Error("candidate_batch_result_ids_mismatch");
      }
      const changed = await tx
        .update(refreshJobBatches)
        .set({
          status: "result_ready",
          resultJson: JSON.stringify(resultByCandidateId),
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(refreshJobBatches.id, batchId),
            eq(refreshJobBatches.status, "running"),
            eq(refreshJobBatches.attemptCount, expectedAttemptCount),
          ),
        )
        .returning({ id: refreshJobBatches.id });
      return changed.length === 1;
    }),
  );
}

/** Mark candidates and their immutable batch saved after idempotent article persistence. */
export async function markCandidateBatchSaved(
  jobId: string,
  executionToken: string,
  batchId: string,
): Promise<boolean> {
  return withBatchWriteBusyRetry(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== hashToken(executionToken))
        throw new Error("refresh_job_not_owned");
      if (job.status !== "running") throw new Error("refresh_job_not_active");
      const [batch] = await tx
        .select()
        .from(refreshJobBatches)
        .where(and(eq(refreshJobBatches.id, batchId), eq(refreshJobBatches.jobId, jobId)));
      if (!batch || batch.status !== "result_ready") return false;
      const now = new Date().toISOString();
      await tx
        .update(refreshJobCandidates)
        .set({ status: "saved", errorCode: null, updatedAt: now })
        .where(eq(refreshJobCandidates.batchId, batchId));
      const changed = await tx
        .update(refreshJobBatches)
        .set({ status: "saved", completedAt: now, updatedAt: now })
        .where(and(eq(refreshJobBatches.id, batchId), eq(refreshJobBatches.status, "result_ready")))
        .returning({ id: refreshJobBatches.id });
      return changed.length === 1;
    }),
  );
}

export async function markCandidateBatchFailed(
  jobId: string,
  executionToken: string,
  batchId: string,
  errorCode: string,
  expectedAttemptCount?: number,
): Promise<boolean> {
  return setBatchState(
    jobId,
    executionToken,
    batchId,
    ["pending", "running"],
    "failed",
    errorCode,
    expectedAttemptCount,
  );
}

/** Requeue the same immutable membership only while the configured attempt budget remains. */
export async function retryFailedCandidateBatch(
  jobId: string,
  executionToken: string,
  batchId: string,
  maxAttempts = 2,
): Promise<boolean> {
  return withBatchWriteBusyRetry(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== hashToken(executionToken))
        throw new Error("refresh_job_not_owned");
      if (job.status !== "running") throw new Error("refresh_job_not_active");
      const [batch] = await tx
        .select()
        .from(refreshJobBatches)
        .where(and(eq(refreshJobBatches.id, batchId), eq(refreshJobBatches.jobId, jobId)));
      if (!batch || batch.status !== "failed" || batch.attemptCount >= maxAttempts) return false;
      const now = new Date().toISOString();
      await tx
        .update(refreshJobCandidates)
        .set({ status: "batched", errorCode: null, updatedAt: now })
        .where(
          and(eq(refreshJobCandidates.batchId, batchId), eq(refreshJobCandidates.status, "failed")),
        );
      const changed = await tx
        .update(refreshJobBatches)
        .set({ status: "pending", errorCode: null, updatedAt: now })
        .where(and(eq(refreshJobBatches.id, batchId), eq(refreshJobBatches.status, "failed")))
        .returning({ id: refreshJobBatches.id });
      return changed.length === 1;
    }),
  );
}

export async function markCandidateBatchUnknown(
  jobId: string,
  executionToken: string,
  batchId: string,
  errorCode: string,
  expectedAttemptCount?: number,
): Promise<boolean> {
  return setBatchState(
    jobId,
    executionToken,
    batchId,
    ["running"],
    "unknown",
    errorCode,
    expectedAttemptCount,
  );
}

/** Retry an ambiguous batch result a finite number of times using its frozen ID membership. */
export async function recoverUnknownCandidateBatch(
  jobId: string,
  executionToken: string,
  batchId: string,
  maxAttempts = 2,
): Promise<"retry" | "failed" | "not-claimable"> {
  return withBatchWriteBusyRetry(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== hashToken(executionToken))
        throw new Error("refresh_job_not_owned");
      if (job.status !== "running") throw new Error("refresh_job_not_active");
      const [batch] = await tx
        .select()
        .from(refreshJobBatches)
        .where(and(eq(refreshJobBatches.id, batchId), eq(refreshJobBatches.jobId, jobId)));
      if (!batch || batch.status !== "unknown") return "not-claimable";

      const now = new Date().toISOString();
      if (batch.attemptCount >= maxAttempts) {
        await tx
          .update(refreshJobCandidates)
          .set({ status: "failed", errorCode: "candidate-batch-retry-exhausted", updatedAt: now })
          .where(eq(refreshJobCandidates.batchId, batchId));
        await tx
          .update(refreshJobBatches)
          .set({
            status: "failed",
            errorCode: "candidate-batch-retry-exhausted",
            completedAt: now,
            updatedAt: now,
          })
          .where(and(eq(refreshJobBatches.id, batchId), eq(refreshJobBatches.status, "unknown")));
        return "failed";
      }

      await tx
        .update(refreshJobCandidates)
        .set({ status: "batched", errorCode: null, updatedAt: now })
        .where(eq(refreshJobCandidates.batchId, batchId));
      const changed = await tx
        .update(refreshJobBatches)
        .set({ status: "pending", errorCode: null, updatedAt: now })
        .where(
          and(
            eq(refreshJobBatches.id, batchId),
            eq(refreshJobBatches.status, "unknown"),
            eq(refreshJobBatches.attemptCount, batch.attemptCount),
          ),
        )
        .returning({ id: refreshJobBatches.id });
      return changed.length === 1 ? "retry" : "not-claimable";
    }),
  );
}

async function setBatchState(
  jobId: string,
  executionToken: string,
  batchId: string,
  from: CandidateBatchStatus[],
  status: "failed" | "unknown",
  errorCode: string,
  expectedAttemptCount?: number,
): Promise<boolean> {
  const sanitized = sanitizeErrorCode(errorCode);
  const now = new Date().toISOString();
  return withBatchWriteBusyRetry(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== hashToken(executionToken))
        throw new Error("refresh_job_not_owned");
      if (job.status !== "running") throw new Error("refresh_job_not_active");
      const conditions = [
        eq(refreshJobBatches.id, batchId),
        eq(refreshJobBatches.jobId, jobId),
        inArray(refreshJobBatches.status, from),
      ];
      if (expectedAttemptCount !== undefined) {
        conditions.push(eq(refreshJobBatches.attemptCount, expectedAttemptCount));
      }
      const changed = await tx
        .update(refreshJobBatches)
        .set({ status, errorCode: sanitized, updatedAt: now })
        .where(and(...conditions))
        .returning({ id: refreshJobBatches.id });
      if (changed.length === 1 && status === "failed") {
        await tx
          .update(refreshJobCandidates)
          .set({ status: "failed", errorCode: sanitized, updatedAt: now })
          .where(eq(refreshJobCandidates.batchId, batchId));
      }
      return changed.length === 1;
    }),
  );
}
