import { afterEach, describe, expect, test, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { db } from "@/lib/db";
import * as schema from "@/lib/db/schema";
import { SOURCE_IDS } from "@/lib/news/registry";
import {
  bindWorkflowRun,
  canStartRefreshSource,
  claimRefreshSource,
  claimSingleRefresh,
  finishRefreshJob,
  getActiveRefreshSlot,
  getOwnedRefreshJob,
  getRefreshJobSources,
  isRefreshCacheInvalidationPending,
  markEnqueueUnknown,
  markNeedsReconciliation,
  markRefreshSourceFailed,
  markRefreshSourceInvalidated,
  markRefreshSourceSaved,
  markRefreshSourceUnknown,
  recordAdapterStart,
  recoverRefreshSource,
  releaseSingleRefresh,
  startAggregateJob,
} from "@/lib/db/repository/refresh-job-repository";
import { reconcileTerminalRefreshJob } from "@/lib/db/repository/refresh-job-recovery";
import { withRetryableWrite } from "@/lib/db/repository/refresh-repository-utils";
import { refreshJobSlot, refreshJobs, refreshJobSources } from "@/lib/db/schema";

const createdJobs: string[] = [];

async function newBoundJob() {
  const started = await startAggregateJob();
  if (started.kind !== "created" || !started.job || !started.executionToken) {
    throw new Error("failed to create refresh test job");
  }
  createdJobs.push(started.job.id);
  const runId = `test-run-${started.job.id}`;
  expect(await bindWorkflowRun(started.job.id, started.executionToken, runId)).toBe(true);
  return { ...started, runId };
}

afterEach(async () => {
  if (createdJobs.length) {
    await db.delete(refreshJobs).where(inArray(refreshJobs.id, createdJobs));
    createdJobs.length = 0;
  }
  await db.delete(refreshJobSlot).where(eq(refreshJobSlot.id, 1));
});

describe("refresh job repository", () => {
  test("marks an enqueue as unknown only for its owner and unbound job", async () => {
    const job = await startAggregateJob();
    expect(job.kind).toBe("created");
    createdJobs.push(job.job!.id);

    expect(await markEnqueueUnknown(job.job!.id, "wrong-token")).toBe(false);
    expect(await markEnqueueUnknown(job.job!.id, job.executionToken!)).toBe(true);
    expect(await markEnqueueUnknown(job.job!.id, job.executionToken!)).toBe(true);
    expect(await bindWorkflowRun(job.job!.id, job.executionToken!, "run-1")).toBe(true);
    expect(await markEnqueueUnknown(job.job!.id, job.executionToken!)).toBe(false);
  });

  test("creates a registry-ordered source snapshot and joins duplicate aggregate requests", async () => {
    const first = await startAggregateJob();
    expect(first.kind).toBe("created");
    expect(first.job).not.toBeNull();
    expect(first.executionToken).toBeTruthy();
    createdJobs.push(first.job!.id);

    const sources = await getRefreshJobSources(first.job!.id);
    expect(sources.map((source) => source.sourceId)).toEqual(SOURCE_IDS);
    expect(sources.map((source) => source.ordinal)).toEqual(SOURCE_IDS.map((_, i) => i));
    expect(first.job!.status).toBe("enqueue_unknown");
    expect(first.job!.ownerTokenHash).not.toBe(first.executionToken);

    const duplicate = await startAggregateJob();
    expect(duplicate.kind).toBe("joined");
    expect(duplicate.job?.id).toBe(first.job!.id);
    expect(duplicate.executionToken).toBeUndefined();
  });

  test("does not join a stale slot whose aggregate job row is missing", async () => {
    const first = await startAggregateJob();
    expect(first.kind).toBe("created");
    createdJobs.push(first.job!.id);
    await db.delete(refreshJobs).where(eq(refreshJobs.id, first.job!.id));

    await expect(startAggregateJob()).resolves.toMatchObject({ kind: "busy", job: null });
  });

  test("refuses a completed terminal status while source checkpoints remain pending", async () => {
    const job = await startAggregateJob();
    expect(job.kind).toBe("created");
    createdJobs.push(job.job!.id);

    expect(await finishRefreshJob(job.job!.id, job.executionToken!, "completed")).toBe(false);
    expect((await getOwnedRefreshJob(job.job!.id))?.status).toBe("enqueue_unknown");
  });

  test("serializes concurrent aggregate starts to one job", async () => {
    const [left, right] = await Promise.all([startAggregateJob(), startAggregateJob()]);
    const created = [left, right].filter((result) => result.kind === "created");
    const joined = [left, right].filter((result) => result.kind === "joined");
    expect(created).toHaveLength(1);
    expect(joined).toHaveLength(1);
    expect(left.job?.id).toBe(right.job?.id);
    createdJobs.push(created[0]!.job!.id);
    expect(await getRefreshJobSources(created[0]!.job!.id)).toHaveLength(SOURCE_IDS.length);
  });

  test("serializes a concurrent aggregate start against a single-source claim", async () => {
    const [aggregate, single] = await Promise.all([startAggregateJob(), claimSingleRefresh()]);
    if (aggregate.kind === "created") {
      createdJobs.push(aggregate.job!.id);
      expect(single.kind).toBe("busy");
      expect((await getActiveRefreshSlot())?.ownerId).toBe(aggregate.job!.id);
    } else {
      expect(aggregate.kind).toBe("busy");
      expect(single.kind).toBe("claimed");
      expect((await getActiveRefreshSlot())?.ownerId).toBe(single.ownerId);
    }
  });

  test("single-source and aggregate refreshes mutually exclude one another", async () => {
    const single = await claimSingleRefresh();
    expect(single.kind).toBe("claimed");
    expect(await startAggregateJob()).toMatchObject({ kind: "busy", job: null });
    expect(await releaseSingleRefresh(single.ownerId!, "wrong-token")).toBe(false);
    expect(await releaseSingleRefresh(single.ownerId!, single.ownerToken!)).toBe(true);

    const aggregate = await startAggregateJob();
    expect(aggregate.kind).toBe("created");
    createdJobs.push(aggregate.job!.id);
    await db
      .update(refreshJobSlot)
      .set({ acquiredAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
      .where(eq(refreshJobSlot.id, 1));
    expect(await claimSingleRefresh()).toEqual({ kind: "busy" });
  });

  test("recovers only an expired, identified Vercel request owner with an atomic token fence", async () => {
    const original = await claimSingleRefresh({ kind: "request-60-v1", deploymentId: "dpl-test" });
    expect(original.kind).toBe("claimed");
    await db
      .update(refreshJobSlot)
      .set({ recoveryAfter: new Date(Date.now() - 1_000).toISOString() })
      .where(eq(refreshJobSlot.id, 1));

    const recovered = await claimSingleRefresh({ kind: "request-60-v1", deploymentId: "dpl-test" });
    expect(recovered.kind).toBe("claimed");
    expect(recovered.ownerId).not.toBe(original.ownerId);
    expect(await releaseSingleRefresh(original.ownerId!, original.ownerToken!)).toBe(false);
    expect((await getActiveRefreshSlot())?.ownerId).toBe(recovered.ownerId);
    expect(await releaseSingleRefresh(recovered.ownerId!, recovered.ownerToken!)).toBe(true);
  });

  test("does not recover unknown legacy owners or aggregate job owners", async () => {
    const legacy = await claimSingleRefresh();
    expect(legacy.kind).toBe("claimed");
    await db
      .update(refreshJobSlot)
      .set({ acquiredAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
      .where(eq(refreshJobSlot.id, 1));
    expect(await claimSingleRefresh({ kind: "request-60-v1", deploymentId: "dpl-test" })).toEqual({
      kind: "busy",
    });
    await releaseSingleRefresh(legacy.ownerId!, legacy.ownerToken!);

    const aggregate = await startAggregateJob();
    expect(aggregate.kind).toBe("created");
    createdJobs.push(aggregate.job!.id);
    await db
      .update(refreshJobSlot)
      .set({ acquiredAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
      .where(eq(refreshJobSlot.id, 1));
    expect(await claimSingleRefresh({ kind: "request-60-v1", deploymentId: "dpl-test" })).toEqual({
      kind: "busy",
    });
    expect((await getActiveRefreshSlot())?.ownerKind).toBe("job");
  });

  test("only the owner can bind a Workflow run and a job never adopts another run", async () => {
    const job = await startAggregateJob();
    expect(job.job).not.toBeNull();
    createdJobs.push(job.job!.id);
    expect(await bindWorkflowRun(job.job!.id, "wrong-token", "run-a")).toBe(false);
    expect(await bindWorkflowRun(job.job!.id, job.executionToken!, "run-a")).toBe(true);
    expect(await bindWorkflowRun(job.job!.id, job.executionToken!, "run-a")).toBe(true);
    expect(await bindWorkflowRun(job.job!.id, job.executionToken!, "run-b")).toBe(false);
    expect(await getOwnedRefreshJob(job.job!.id, "different-owner")).toBeNull();
    expect((await getOwnedRefreshJob(job.job!.id))?.workflowRunId).toBe("run-a");
  });

  test("rejects run binding and reconciliation when the active slot fence changed", async () => {
    const job = await newBoundJob();
    await db
      .update(refreshJobSlot)
      .set({ ownerId: "replacement-job" })
      .where(eq(refreshJobSlot.id, 1));

    expect(await bindWorkflowRun(job.job!.id, job.executionToken!, "run-replacement")).toBe(false);
    expect(await markNeedsReconciliation(job.job!.id, job.executionToken!, "recovery-needed")).toBe(
      false,
    );
    expect(await finishRefreshJob(job.job!.id, job.executionToken!, "failed")).toBe(false);
  });

  test("returns null for an out-of-order source claim and a lost active-slot fence", async () => {
    const job = await newBoundJob();
    const sourceId = SOURCE_IDS[0]!;
    expect(await claimRefreshSource(job.job!.id, "wrong-token", sourceId)).toBeNull();
    expect(await canStartRefreshSource(job.job!.id, "wrong-token", sourceId, 1)).toBe(false);
    expect(await claimRefreshSource(job.job!.id, job.executionToken!, SOURCE_IDS[1]!)).toBeNull();
    const claim = await claimRefreshSource(job.job!.id, job.executionToken!, sourceId);
    expect(claim).not.toBeNull();

    await db
      .update(refreshJobSlot)
      .set({ ownerId: "replacement-job" })
      .where(eq(refreshJobSlot.id, 1));
    expect(await claimRefreshSource(job.job!.id, job.executionToken!, SOURCE_IDS[2]!)).toBeNull();
    expect(
      await recordAdapterStart(job.job!.id, job.executionToken!, sourceId, claim!.attemptCount),
    ).toBe(false);
    expect(
      await canStartRefreshSource(job.job!.id, job.executionToken!, sourceId, claim!.attemptCount),
    ).toBe(false);
    expect(
      await markRefreshSourceSaved(
        job.job!.id,
        job.executionToken!,
        sourceId,
        claim!.attemptCount,
        1,
      ),
    ).toBe(false);
    expect(
      await markRefreshSourceFailed(
        job.job!.id,
        job.executionToken!,
        sourceId,
        "fetch_failed",
        claim!.attemptCount,
      ),
    ).toBe(false);
    expect(
      await isRefreshCacheInvalidationPending(job.job!.id, job.executionToken!, sourceId),
    ).toBe(false);
    expect(
      await recoverRefreshSource(job.job!.id, job.executionToken!, sourceId, claim!.attemptCount),
    ).toEqual({ kind: "unchanged" });
    expect(
      await recoverRefreshSource(job.job!.id, "wrong-token", sourceId, claim!.attemptCount),
    ).toEqual({ kind: "unchanged" });
  });

  test("returns null when source claim or revision compare-and-set loses a race", async () => {
    const job = await newBoundJob();
    const currentJob = (await getOwnedRefreshJob(job.job!.id))!;
    const sourceId = SOURCE_IDS[0]!;
    const slot = await getActiveRefreshSlot();
    const sources = await getRefreshJobSources(job.job!.id);
    const createDatabase = (sourceClaimResult: unknown[], revisedResult: unknown[]) =>
      ({
        transaction: async (operation: (tx: never) => Promise<unknown>) =>
          operation({
            select: () => ({
              from: (table: unknown) => ({
                where: () =>
                  table === refreshJobSources
                    ? { orderBy: async () => sources }
                    : Promise.resolve(
                        table === refreshJobs
                          ? [currentJob]
                          : table === refreshJobSlot
                            ? [slot]
                            : [],
                      ),
              }),
            }),
            update: (table: unknown) => ({
              set: () => ({
                where: () => ({
                  returning: async () =>
                    table === refreshJobSources ? sourceClaimResult : revisedResult,
                }),
              }),
            }),
          } as never),
      }) as never;

    expect(
      await claimRefreshSource(job.job!.id, job.executionToken!, sourceId, createDatabase([], [])),
    ).toBeNull();
    expect(
      await claimRefreshSource(
        job.job!.id,
        job.executionToken!,
        sourceId,
        createDatabase([{ ...sources[0], status: "executing", attemptCount: 1 }], []),
      ),
    ).toBeNull();
  });

  test("keeps the job active when terminal compare-and-set updates no row", async () => {
    const job = await newBoundJob();
    const slot = await getActiveRefreshSlot();
    const sources = await getRefreshJobSources(job.job!.id);
    const tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: async () =>
            table === refreshJobs ? [job.job] : table === refreshJobSlot ? [slot] : sources,
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [] }),
        }),
      }),
    };
    const transaction = vi
      .spyOn(db, "transaction")
      .mockImplementation((async (operation: (transaction: never) => Promise<unknown>) =>
        operation(tx as never)) as never);

    try {
      expect(await finishRefreshJob(job.job!.id, job.executionToken!, "failed")).toBe(false);
    } finally {
      transaction.mockRestore();
    }
  });

  test("leaves recovery unchanged when either source update compare-and-set loses", async () => {
    const job = await newBoundJob();
    const currentJob = (await getOwnedRefreshJob(job.job!.id))!;
    const slot = await getActiveRefreshSlot();
    const source = (await getRefreshJobSources(job.job!.id))[0]!;
    const sourceId = SOURCE_IDS[0]!;
    const recoverWithoutUpdate = async (attemptCount: number) => {
      const tx = {
        select: () => ({
          from: (table: unknown) => ({
            where: async () =>
              table === refreshJobs
                ? [currentJob]
                : table === refreshJobSlot
                  ? [slot]
                  : [{ ...source, status: "executing", attemptCount }],
          }),
        }),
        update: () => ({
          set: () => ({
            where: () => ({ returning: async () => [] }),
          }),
        }),
      };
      const transaction = vi
        .spyOn(db, "transaction")
        .mockImplementation((async (operation: (transaction: never) => Promise<unknown>) =>
          operation(tx as never)) as never);
      try {
        return await recoverRefreshSource(job.job!.id, job.executionToken!, sourceId, attemptCount);
      } finally {
        transaction.mockRestore();
      }
    };

    expect(await recoverWithoutUpdate(2)).toEqual({ kind: "unchanged" });
    expect(await recoverWithoutUpdate(1)).toEqual({ kind: "unchanged" });
  });

  test("propagates non-retryable claim and terminal-recovery failures", async () => {
    const job = await newBoundJob();
    const failure = new Error("database unavailable");
    const failingDatabase = {
      transaction: async () => {
        throw failure;
      },
    } as never;
    await expect(
      claimRefreshSource(job.job!.id, job.executionToken!, SOURCE_IDS[0]!, failingDatabase),
    ).rejects.toBe(failure);

    await expect(withRetryableWrite(async () => Promise.reject(failure))).rejects.toBe(failure);

    await markNeedsReconciliation(job.job!.id, job.executionToken!, "recovery-needed");
    const batch = vi.spyOn(db.$client, "batch").mockRejectedValueOnce("non-error database failure");
    await expect(reconcileTerminalRefreshJob(job.job!.id, job.runId, "failed")).rejects.toBe(
      "non-error database failure",
    );
    batch.mockRestore();
  });

  test("retries a write after an explicit SQLITE_LOCKED conflict", async () => {
    let attempts = 0;
    await expect(
      withRetryableWrite(async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error("database locked"), { code: "SQLITE_LOCKED" });
        }
        return "saved";
      }),
    ).resolves.toBe("saved");
    expect(attempts).toBe(2);
  });

  test("needs-reconciliation preserves the slot and stores only a sanitized code", async () => {
    const job = await startAggregateJob();
    expect(job.kind).toBe("created");
    createdJobs.push(job.job!.id);

    expect(await markNeedsReconciliation(job.job!.id, "wrong-token", "unsafe detail")).toBe(false);
    expect(
      await markNeedsReconciliation(job.job!.id, job.executionToken!, "Gemini key=secret value"),
    ).toBe(true);
    const saved = await getOwnedRefreshJob(job.job!.id);
    expect(saved?.status).toBe("needs_reconciliation");
    expect(saved?.errorCode).toBe("unknown_error");
    expect(await markNeedsReconciliation(job.job!.id, job.executionToken!, "later_error")).toBe(
      true,
    );
    expect(saved?.errorCode).not.toContain("secret");
    expect(await bindWorkflowRun(job.job!.id, job.executionToken!, "late-run")).toBe(false);
    expect(await finishRefreshJob(job.job!.id, job.executionToken!, "failed")).toBe(false);
    expect((await getActiveRefreshSlot())?.ownerId).toBe(job.job!.id);
  });

  test("claims a source once, persists the real start gate, then invalidates separately", async () => {
    const job = await newBoundJob();
    const firstSource = SOURCE_IDS[0]!;
    const claim = await claimRefreshSource(job.job!.id, job.executionToken!, firstSource);
    expect(claim?.status).toBe("executing");
    expect(
      await canStartRefreshSource(
        job.job!.id,
        job.executionToken!,
        firstSource,
        claim!.attemptCount,
      ),
    ).toBe(true);
    expect(
      await canStartRefreshSource(
        job.job!.id,
        job.executionToken!,
        firstSource,
        claim!.attemptCount + 1,
      ),
    ).toBe(false);
    expect(await claimRefreshSource(job.job!.id, job.executionToken!, firstSource)).toBeNull();

    const firstStart = new Date().toISOString();
    expect(
      await recordAdapterStart(
        job.job!.id,
        job.executionToken!,
        firstSource,
        claim!.attemptCount,
        firstStart,
      ),
    ).toBe(true);
    expect(
      await canStartRefreshSource(
        job.job!.id,
        job.executionToken!,
        firstSource,
        claim!.attemptCount,
      ),
    ).toBe(false);
    expect(
      await recordAdapterStart(
        job.job!.id,
        "wrong-token",
        firstSource,
        claim!.attemptCount,
        firstStart,
      ),
    ).toBe(false);
    expect(
      await markRefreshSourceInvalidated(
        job.job!.id,
        job.executionToken!,
        firstSource,
        claim!.attemptCount,
      ),
    ).toBe(false);
    expect(
      await markRefreshSourceSaved(job.job!.id, "wrong-token", firstSource, claim!.attemptCount, 3),
    ).toBe(false);
    expect(
      await markRefreshSourceSaved(
        job.job!.id,
        job.executionToken!,
        firstSource,
        claim!.attemptCount,
        3,
        undefined,
        "Partial_Source_Result",
      ),
    ).toBe(true);
    expect(await claimRefreshSource(job.job!.id, job.executionToken!, firstSource)).toBeNull();
    expect((await getRefreshJobSources(job.job!.id))[0]?.errorCode).toBe("partial_source_result");
    // Simulate an invalidation step failure: the saved checkpoint remains retryable.
    expect(
      await isRefreshCacheInvalidationPending(job.job!.id, job.executionToken!, firstSource),
    ).toBe(true);
    expect(await isRefreshCacheInvalidationPending(job.job!.id, "wrong-token", firstSource)).toBe(
      false,
    );
    expect(
      await markRefreshSourceInvalidated(
        job.job!.id,
        job.executionToken!,
        firstSource,
        claim!.attemptCount,
      ),
    ).toBe(true);
    expect((await getRefreshJobSources(job.job!.id))[0]?.errorCode).toBe("partial_source_result");
    expect(await claimRefreshSource(job.job!.id, job.executionToken!, firstSource)).toBeNull();
    expect(
      await isRefreshCacheInvalidationPending(job.job!.id, job.executionToken!, firstSource),
    ).toBe(false);
    expect(
      await markRefreshSourceInvalidated(
        job.job!.id,
        job.executionToken!,
        firstSource,
        claim!.attemptCount,
      ),
    ).toBe(false);

    const nextStart = new Date(Date.parse(firstStart) + 1).toISOString();
    const secondSource = SOURCE_IDS[1]!;
    const nextClaim = await claimRefreshSource(job.job!.id, job.executionToken!, secondSource);
    expect(nextClaim).not.toBeNull();
    expect(
      await recordAdapterStart(
        job.job!.id,
        job.executionToken!,
        secondSource,
        nextClaim!.attemptCount,
        nextStart,
      ),
    ).toBe(true);
  });

  test("allows two ordered active source claims and rejects a third", async () => {
    const job = await newBoundJob();
    const [firstSource, secondSource, thirdSource] = SOURCE_IDS;
    expect(firstSource).toBeDefined();
    expect(secondSource).toBeDefined();
    expect(thirdSource).toBeDefined();

    const initialRevision = (await getOwnedRefreshJob(job.job!.id))!.revision;
    const first = await claimRefreshSource(job.job!.id, job.executionToken!, firstSource!);
    const second = await claimRefreshSource(job.job!.id, job.executionToken!, secondSource!);

    expect(first?.status).toBe("executing");
    expect(second?.status).toBe("executing");
    expect(await claimRefreshSource(job.job!.id, job.executionToken!, thirdSource!)).toBeNull();
    expect(
      (await getRefreshJobSources(job.job!.id)).filter(
        (source) => source.status === "executing" || source.status === "unknown",
      ),
    ).toHaveLength(2);
    expect((await getOwnedRefreshJob(job.job!.id))?.revision).toBe(initialRevision + 2);
  });

  test("serializes claims and preserves revisions across independent database connections", async () => {
    const job = await newBoundJob();
    const [firstSource, secondSource, thirdSource] = SOURCE_IDS;
    const url = process.env.TURSO_DATABASE_URL;
    if (!url) throw new Error("isolated test database URL is missing");
    const clientA = createClient({ url });
    const clientB = createClient({ url });
    const databaseA = drizzle({ client: clientA, schema });
    const databaseB = drizzle({ client: clientB, schema });

    try {
      const initialRevision = (await getOwnedRefreshJob(job.job!.id))!.revision;
      const claims = await Promise.all([
        claimRefreshSource(job.job!.id, job.executionToken!, firstSource!, databaseA),
        claimRefreshSource(job.job!.id, job.executionToken!, secondSource!, databaseB),
      ]);
      expect(claims.map((claim) => claim?.sourceId)).toEqual([firstSource, secondSource]);
      expect((await getOwnedRefreshJob(job.job!.id))?.revision).toBe(initialRevision + 2);
      expect(await claimRefreshSource(job.job!.id, job.executionToken!, thirdSource!)).toBeNull();

      const startRevision = (await getOwnedRefreshJob(job.job!.id))!.revision;
      const started = await Promise.all([
        recordAdapterStart(
          job.job!.id,
          job.executionToken!,
          firstSource!,
          claims[0]!.attemptCount,
          undefined,
          databaseA,
        ),
        recordAdapterStart(
          job.job!.id,
          job.executionToken!,
          secondSource!,
          claims[1]!.attemptCount,
          undefined,
          databaseB,
        ),
      ]);
      expect(started).toEqual([true, true]);
      expect((await getOwnedRefreshJob(job.job!.id))?.revision).toBe(startRevision + 2);
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  test("ambiguous source completion is retained and never releases the active slot", async () => {
    const job = await newBoundJob();
    const sourceId = SOURCE_IDS[0]!;
    const claim = await claimRefreshSource(job.job!.id, job.executionToken!, sourceId);
    expect(claim).not.toBeNull();
    expect(
      await markRefreshSourceUnknown(
        job.job!.id,
        job.executionToken!,
        sourceId,
        "outcome_unknown",
        claim!.attemptCount,
      ),
    ).toBe(true);
    expect(await claimRefreshSource(job.job!.id, job.executionToken!, sourceId)).toBeNull();
    expect(await finishRefreshJob(job.job!.id, job.executionToken!, "failed")).toBe(false);
    expect((await getActiveRefreshSlot())?.ownerId).toBe(job.job!.id);
  });

  test("automatically retries an uncertain read-only source at most twice and fences late workers", async () => {
    const job = await newBoundJob();
    const sourceId = SOURCE_IDS[0]!;
    const first = await claimRefreshSource(job.job!.id, job.executionToken!, sourceId);
    expect(first?.attemptCount).toBe(1);
    expect(
      await recordAdapterStart(job.job!.id, job.executionToken!, sourceId, first!.attemptCount),
    ).toBe(true);
    expect(
      await markRefreshSourceUnknown(
        job.job!.id,
        job.executionToken!,
        sourceId,
        "fetch_outcome_unknown",
        first!.attemptCount,
      ),
    ).toBe(true);

    expect(
      await recoverRefreshSource(job.job!.id, job.executionToken!, sourceId, first!.attemptCount),
    ).toEqual({ kind: "retry", attemptCount: 1 });
    expect(
      await recoverRefreshSource(
        job.job!.id,
        job.executionToken!,
        sourceId,
        first!.attemptCount + 1,
      ),
    ).toEqual({ kind: "unchanged" });
    const second = await claimRefreshSource(job.job!.id, job.executionToken!, sourceId);
    expect(second?.attemptCount).toBe(2);
    expect(
      await recordAdapterStart(job.job!.id, job.executionToken!, sourceId, first!.attemptCount),
    ).toBe(false);
    expect(
      await recordAdapterStart(job.job!.id, job.executionToken!, sourceId, second!.attemptCount),
    ).toBe(true);

    expect(
      await markRefreshSourceUnknown(
        job.job!.id,
        job.executionToken!,
        sourceId,
        "fetch_outcome_unknown",
        second!.attemptCount,
      ),
    ).toBe(true);
    expect(
      await recoverRefreshSource(job.job!.id, job.executionToken!, sourceId, second!.attemptCount),
    ).toEqual({ kind: "failed", attemptCount: 2 });
    expect((await getRefreshJobSources(job.job!.id))[0]?.status).toBe("failed");
    expect((await getRefreshJobSources(job.job!.id))[0]?.errorCode).toBe("source_retry_exhausted");
    expect(
      await recoverRefreshSource(job.job!.id, job.executionToken!, sourceId, second!.attemptCount),
    ).toEqual({ kind: "unchanged" });
  });

  test("job terminalization releases the slot only with proven source completion", async () => {
    const job = await newBoundJob();
    let nextStart = Date.now();
    for (const sourceId of SOURCE_IDS) {
      const sourceClaim = await claimRefreshSource(job.job!.id, job.executionToken!, sourceId);
      expect(sourceClaim).not.toBeNull();
      const startedAt = new Date(nextStart).toISOString();
      expect(
        await recordAdapterStart(
          job.job!.id,
          job.executionToken!,
          sourceId,
          sourceClaim!.attemptCount,
          startedAt,
        ),
      ).toBe(true);
      expect(
        await markRefreshSourceSaved(
          job.job!.id,
          job.executionToken!,
          sourceId,
          sourceClaim!.attemptCount,
          0,
        ),
      ).toBe(true);
      expect(
        await markRefreshSourceInvalidated(
          job.job!.id,
          job.executionToken!,
          sourceId,
          sourceClaim!.attemptCount,
        ),
      ).toBe(true);
      nextStart += 1;
    }
    expect(await finishRefreshJob(job.job!.id, job.executionToken!, "completed")).toBe(true);
    expect(await getActiveRefreshSlot()).toMatchObject({ id: 1, ownerId: null });

    const nextJob = await startAggregateJob();
    expect(nextJob.kind).toBe("created");
    createdJobs.push(nextJob.job!.id);
    expect(await finishRefreshJob(job.job!.id, job.executionToken!, "completed")).toBe(true);
    expect(await finishRefreshJob(job.job!.id, job.executionToken!, "failed")).toBe(false);
    expect(await finishRefreshJob(job.job!.id, "wrong-token", "completed")).toBe(false);
    expect((await getActiveRefreshSlot())?.ownerId).toBe(nextJob.job!.id);
  });
});
