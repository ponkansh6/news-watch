import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import type { SourceId } from "@/lib/news/registry";
import { db } from "../index";
import { refreshJobSlot, refreshJobs, refreshJobSources } from "../schema";
import type { RefreshJobSourceRow, RefreshSourceStatus } from "./refresh-job-repository";
import {
  ACTIVE_SLOT_ID,
  hashToken,
  isRetryableTransactionConflict,
  nowIso,
  sanitizeErrorCode,
  withRetryableWrite,
} from "./refresh-repository-utils";

const CLAIM_REVISION_CONFLICT = Symbol("claim revision conflict");

/** Claims a pending source once, while keeping at most two source attempts active. */
export async function claimRefreshSource(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  database: typeof db = db,
): Promise<RefreshJobSourceRow | null> {
  return claimRefreshSourceWithRetry(jobId, executionToken, sourceId, database, 8);
}

async function claimRefreshSourceWithRetry(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  database: typeof db,
  retriesRemaining: number,
): Promise<RefreshJobSourceRow | null> {
  const now = nowIso();
  const tokenHash = hashToken(executionToken);
  try {
    return await database.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== tokenHash || job.status !== "running") return null;
      const [slot] = await tx
        .select()
        .from(refreshJobSlot)
        .where(eq(refreshJobSlot.id, ACTIVE_SLOT_ID));
      if (
        slot?.ownerId !== jobId ||
        slot.ownerTokenHash !== tokenHash ||
        slot.ownerKind !== "job"
      ) {
        return null;
      }

      const sources = await tx
        .select()
        .from(refreshJobSources)
        .where(eq(refreshJobSources.jobId, jobId))
        .orderBy(asc(refreshJobSources.ordinal));
      const firstPending = sources.find((source) => source.status === "pending");
      const activeCount = sources.filter(
        (source) => source.status === "executing" || source.status === "unknown",
      ).length;
      if (!firstPending || activeCount >= 2) return null;
      if (firstPending.sourceId !== sourceId) {
        const requested = sources.find((source) => source.sourceId === sourceId);
        if (
          requested?.status === "pending" &&
          sources.indexOf(requested) > sources.indexOf(firstPending)
        ) {
          throw CLAIM_REVISION_CONFLICT;
        }
        return null;
      }

      const claimed = await tx
        .update(refreshJobSources)
        .set({
          status: "executing",
          attemptCount: sql`${refreshJobSources.attemptCount} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(refreshJobSources.jobId, jobId),
            eq(refreshJobSources.sourceId, sourceId),
            eq(refreshJobSources.status, "pending"),
          ),
        )
        .returning();
      if (claimed.length !== 1) return null;

      const revised = await tx
        .update(refreshJobs)
        .set({
          currentSourceId: sourceId,
          revision: sql`${refreshJobs.revision} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(refreshJobs.id, jobId),
            eq(refreshJobs.ownerTokenHash, tokenHash),
            eq(refreshJobs.status, "running"),
            eq(refreshJobs.revision, job.revision),
          ),
        )
        .returning({ id: refreshJobs.id });
      if (revised.length !== 1) throw CLAIM_REVISION_CONFLICT;
      return claimed[0];
    });
  } catch (error) {
    if (
      (error === CLAIM_REVISION_CONFLICT || isRetryableTransactionConflict(error)) &&
      retriesRemaining > 1
    ) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(10 * 2 ** (8 - retriesRemaining), 250)),
      );
      return claimRefreshSourceWithRetry(
        jobId,
        executionToken,
        sourceId,
        database,
        retriesRemaining - 1,
      );
    }
    if (error === CLAIM_REVISION_CONFLICT) return null;
    throw error;
  }
}

export type RecoverRefreshSourceResult =
  | { kind: "retry"; attemptCount: number }
  | { kind: "failed"; attemptCount: number }
  | { kind: "unchanged" };

/**
 * Reopens an uncertain, read-only adapter fetch a bounded number of times.
 * Candidate persistence is idempotent and atomic with the saved checkpoint,
 * so a late duplicate fetch cannot overwrite a completed source.
 */
export async function recoverRefreshSource(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  expectedAttemptCount: number,
  maxAttempts = 2,
): Promise<RecoverRefreshSourceResult> {
  const now = nowIso();
  const tokenHash = hashToken(executionToken);
  return withRetryableWrite(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== tokenHash || job.status !== "running") {
        return { kind: "unchanged" };
      }
      const [slot] = await tx
        .select()
        .from(refreshJobSlot)
        .where(eq(refreshJobSlot.id, ACTIVE_SLOT_ID));
      if (
        slot?.ownerId !== jobId ||
        slot.ownerTokenHash !== tokenHash ||
        slot.ownerKind !== "job"
      ) {
        return { kind: "unchanged" };
      }
      const [source] = await tx
        .select()
        .from(refreshJobSources)
        .where(and(eq(refreshJobSources.jobId, jobId), eq(refreshJobSources.sourceId, sourceId)));
      if (
        !source ||
        source.attemptCount !== expectedAttemptCount ||
        (source.status !== "executing" && source.status !== "unknown")
      ) {
        return { kind: "unchanged" };
      }

      if (source.attemptCount >= maxAttempts) {
        const changed = await tx
          .update(refreshJobSources)
          .set({
            status: "failed",
            errorCode: "source_retry_exhausted",
            completedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(refreshJobSources.jobId, jobId),
              eq(refreshJobSources.sourceId, sourceId),
              eq(refreshJobSources.attemptCount, expectedAttemptCount),
              or(
                eq(refreshJobSources.status, "executing"),
                eq(refreshJobSources.status, "unknown"),
              ),
            ),
          )
          .returning({ sourceId: refreshJobSources.sourceId });
        if (changed.length !== 1) return { kind: "unchanged" };
        await tx
          .update(refreshJobs)
          .set({ revision: sql`${refreshJobs.revision} + 1`, updatedAt: now })
          .where(and(eq(refreshJobs.id, jobId), eq(refreshJobs.ownerTokenHash, tokenHash)));
        return { kind: "failed", attemptCount: source.attemptCount };
      }

      const changed = await tx
        .update(refreshJobSources)
        .set({ status: "pending", adapterStartedAt: null, errorCode: null, updatedAt: now })
        .where(
          and(
            eq(refreshJobSources.jobId, jobId),
            eq(refreshJobSources.sourceId, sourceId),
            eq(refreshJobSources.attemptCount, expectedAttemptCount),
            or(eq(refreshJobSources.status, "executing"), eq(refreshJobSources.status, "unknown")),
          ),
        )
        .returning({ sourceId: refreshJobSources.sourceId });
      if (changed.length !== 1) return { kind: "unchanged" };
      await tx
        .update(refreshJobs)
        .set({ revision: sql`${refreshJobs.revision} + 1`, updatedAt: now })
        .where(and(eq(refreshJobs.id, jobId), eq(refreshJobs.ownerTokenHash, tokenHash)));
      return { kind: "retry", attemptCount: source.attemptCount };
    }),
  );
}

/** Persists the true adapter-call boundary timestamp before calling an adapter. */
export async function recordAdapterStart(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  sourceAttemptCount: number,
  startedAt = nowIso(),
  database: typeof db = db,
): Promise<boolean> {
  const tokenHash = hashToken(executionToken);
  return withRetryableWrite(() =>
    database.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== tokenHash || job.status !== "running") return false;
      const [slot] = await tx
        .select()
        .from(refreshJobSlot)
        .where(eq(refreshJobSlot.id, ACTIVE_SLOT_ID));
      if (slot?.ownerId !== jobId || slot.ownerTokenHash !== tokenHash) return false;
      const changed = await tx
        .update(refreshJobSources)
        .set({ adapterStartedAt: startedAt, updatedAt: startedAt })
        .where(
          and(
            eq(refreshJobSources.jobId, jobId),
            eq(refreshJobSources.sourceId, sourceId),
            eq(refreshJobSources.status, "executing"),
            eq(refreshJobSources.attemptCount, sourceAttemptCount),
            isNull(refreshJobSources.adapterStartedAt),
          ),
        )
        .returning({ sourceId: refreshJobSources.sourceId });
      if (changed.length !== 1) return false;
      await tx
        .update(refreshJobs)
        .set({ revision: sql`${refreshJobs.revision} + 1`, updatedAt: startedAt })
        .where(and(eq(refreshJobs.id, jobId), eq(refreshJobs.ownerTokenHash, tokenHash)));
      return true;
    }),
  );
}

/** Checks ownership and source state immediately before adapter invocation. */
export async function canStartRefreshSource(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  sourceAttemptCount: number,
  _now?: string,
): Promise<boolean> {
  const tokenHash = hashToken(executionToken);
  return withRetryableWrite(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== tokenHash || job.status !== "running") return false;
      const [slot] = await tx
        .select()
        .from(refreshJobSlot)
        .where(eq(refreshJobSlot.id, ACTIVE_SLOT_ID));
      if (
        slot?.ownerId !== jobId ||
        slot.ownerTokenHash !== tokenHash ||
        slot.ownerKind !== "job"
      ) {
        return false;
      }
      const [source] = await tx
        .select()
        .from(refreshJobSources)
        .where(
          and(
            eq(refreshJobSources.jobId, jobId),
            eq(refreshJobSources.sourceId, sourceId),
            eq(refreshJobSources.status, "executing"),
            eq(refreshJobSources.attemptCount, sourceAttemptCount),
            isNull(refreshJobSources.adapterStartedAt),
          ),
        );
      return Boolean(source);
    }),
  );
}

/** Records successful persistence; cache invalidation remains a separate checkpoint. */
export async function markRefreshSourceSaved(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  sourceAttemptCount: number,
  resultCount: number,
  savedAt = nowIso(),
  errorCode?: string,
): Promise<boolean> {
  return updateOwnedSource(jobId, executionToken, sourceId, sourceAttemptCount, "executing", {
    status: "saved",
    resultCount,
    errorCode: errorCode ? sanitizeErrorCode(errorCode) : null,
    savedAt,
    completedAt: savedAt,
    updatedAt: savedAt,
  });
}

/** A Workflow retry can repeat only invalidation while this checkpoint remains saved. */
export async function isRefreshCacheInvalidationPending(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
): Promise<boolean> {
  const tokenHash = hashToken(executionToken);
  const [job] = await db.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
  if (!job || job.ownerTokenHash !== tokenHash || job.status !== "running") return false;
  const [slot] = await db
    .select()
    .from(refreshJobSlot)
    .where(eq(refreshJobSlot.id, ACTIVE_SLOT_ID));
  if (slot?.ownerKind !== "job" || slot.ownerId !== jobId || slot.ownerTokenHash !== tokenHash) {
    return false;
  }
  const [source] = await db
    .select({ status: refreshJobSources.status })
    .from(refreshJobSources)
    .where(and(eq(refreshJobSources.jobId, jobId), eq(refreshJobSources.sourceId, sourceId)));
  return source?.status === "saved";
}

/** Marks cache invalidation complete only after the source data is safely saved. */
export async function markRefreshSourceInvalidated(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  sourceAttemptCount: number,
  invalidatedAt = nowIso(),
): Promise<boolean> {
  return updateOwnedSource(jobId, executionToken, sourceId, sourceAttemptCount, "saved", {
    status: "invalidated",
    cacheInvalidatedAt: invalidatedAt,
    updatedAt: invalidatedAt,
  });
}

/** Marks a definitively failed source; ambiguous side-effect outcomes should use unknown. */
export async function markRefreshSourceFailed(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  errorCode: string,
  sourceAttemptCount: number,
): Promise<boolean> {
  const at = nowIso();
  return updateOwnedSource(jobId, executionToken, sourceId, sourceAttemptCount, "executing", {
    status: "failed",
    errorCode,
    completedAt: at,
    updatedAt: at,
  });
}

/** Preserves an ambiguous checkpoint so a duplicate delivery cannot repeat side effects. */
export async function markRefreshSourceUnknown(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  errorCode: string,
  sourceAttemptCount: number,
): Promise<boolean> {
  const at = nowIso();
  return updateOwnedSource(jobId, executionToken, sourceId, sourceAttemptCount, "executing", {
    status: "unknown",
    errorCode,
    updatedAt: at,
  });
}

async function updateOwnedSource(
  jobId: string,
  executionToken: string,
  sourceId: SourceId,
  sourceAttemptCount: number,
  expectedStatus: RefreshSourceStatus,
  patch: Partial<typeof refreshJobSources.$inferInsert>,
): Promise<boolean> {
  const tokenHash = hashToken(executionToken);
  return withRetryableWrite(() =>
    db.transaction(async (tx) => {
      const [job] = await tx.select().from(refreshJobs).where(eq(refreshJobs.id, jobId));
      if (!job || job.ownerTokenHash !== tokenHash || job.status !== "running") return false;
      const [slot] = await tx
        .select()
        .from(refreshJobSlot)
        .where(eq(refreshJobSlot.id, ACTIVE_SLOT_ID));
      if (slot?.ownerId !== jobId || slot.ownerTokenHash !== tokenHash) return false;
      const changed = await tx
        .update(refreshJobSources)
        .set(patch)
        .where(
          and(
            eq(refreshJobSources.jobId, jobId),
            eq(refreshJobSources.sourceId, sourceId),
            eq(refreshJobSources.attemptCount, sourceAttemptCount),
            eq(refreshJobSources.status, expectedStatus),
          ),
        )
        .returning({ sourceId: refreshJobSources.sourceId });
      if (changed.length !== 1) return false;
      await tx
        .update(refreshJobs)
        .set({ revision: sql`${refreshJobs.revision} + 1`, updatedAt: nowIso() })
        .where(and(eq(refreshJobs.id, jobId), eq(refreshJobs.ownerTokenHash, tokenHash)));
      return true;
    }),
  );
}
