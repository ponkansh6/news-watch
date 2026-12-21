import { afterEach, describe, expect, test, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { db } from "@/lib/db";
import * as schema from "@/lib/db/schema";
import { SOURCE_IDS } from "@/lib/news/registry";
import {
  bindWorkflowRun,
  markNeedsReconciliation,
  startAggregateJob,
} from "@/lib/db/repository/refresh-job-repository";
import { reconcileTerminalRefreshJob } from "@/lib/db/repository/refresh-job-recovery";
import { refreshJobBatches, refreshJobSlot, refreshJobSources, refreshJobs } from "@/lib/db/schema";

const createdJobs: string[] = [];

async function heldJob() {
  const created = await startAggregateJob();
  if (created.kind !== "created" || !created.job || !created.executionToken) {
    throw new Error("failed to create recovery test job");
  }
  createdJobs.push(created.job.id);
  const runId = `recovery-run-${created.job.id}`;
  expect(await bindWorkflowRun(created.job.id, created.executionToken, runId)).toBe(true);
  expect(
    await markNeedsReconciliation(created.job.id, created.executionToken, "workflow_error"),
  ).toBe(true);
  return { jobId: created.job.id, runId };
}

async function markAllSourcesInvalidated(jobId: string) {
  await db
    .update(refreshJobSources)
    .set({ status: "invalidated", cacheInvalidatedAt: new Date().toISOString() })
    .where(eq(refreshJobSources.jobId, jobId));
}

afterEach(async () => {
  if (createdJobs.length) {
    await db.delete(refreshJobs).where(inArray(refreshJobs.id, createdJobs));
    createdJobs.length = 0;
  }
  await db.delete(refreshJobSlot).where(eq(refreshJobSlot.id, 1));
});

describe("refresh job recovery repository", () => {
  test("reports missing, active, and invalid snapshot states without releasing ownership", async () => {
    await expect(reconcileTerminalRefreshJob("missing-job", "run", "failed")).resolves.toEqual({
      kind: "not_found",
    });

    const job = await heldJob();
    await expect(
      reconcileTerminalRefreshJob(job.jobId, "different-run", "completed"),
    ).resolves.toEqual({
      kind: "wrong_state",
    });

    await db.update(refreshJobs).set({ sourceIds: "{" }).where(eq(refreshJobs.id, job.jobId));
    await expect(reconcileTerminalRefreshJob(job.jobId, job.runId, "completed")).resolves.toEqual({
      kind: "unsafe_checkpoint",
    });
    expect(
      (await db.select().from(refreshJobSlot).where(eq(refreshJobSlot.id, 1)))[0]?.ownerId,
    ).toBe(job.jobId);
  });

  test("does not call a failed workflow completed when all source checkpoints are invalidated", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);

    const result = await reconcileTerminalRefreshJob(job.jobId, job.runId, "failed");

    expect(result).toMatchObject({ kind: "reconciled", status: "partial" });
    expect(
      (await db.select().from(refreshJobs).where(eq(refreshJobs.id, job.jobId)))[0]?.status,
    ).toBe("partial");
  });

  test("marks completed workflow runs completed when every source is invalidated", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);

    const result = await reconcileTerminalRefreshJob(job.jobId, job.runId, "completed");

    expect(result).toMatchObject({ kind: "reconciled", status: "completed" });
  });

  test("retries an atomic reconciliation batch after a SQLite lock conflict", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    const originalClient = db.$client;
    const originalBatch = originalClient.batch.bind(originalClient);
    let attempts = 0;
    const retryingClient = new Proxy(originalClient, {
      get(target, property, receiver) {
        if (property === "batch") {
          return async (...args: Parameters<typeof originalClient.batch>) => {
            attempts++;
            if (attempts === 1) {
              throw Object.assign(new Error("database locked"), { code: "SQLITE_BUSY" });
            }
            return originalBatch(...args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const retryingDatabase = new Proxy(db, {
      get(target, property, receiver) {
        return property === "$client" ? retryingClient : Reflect.get(target, property, receiver);
      },
    });

    await expect(
      reconcileTerminalRefreshJob(job.jobId, job.runId, "completed", undefined, retryingDatabase),
    ).resolves.toMatchObject({ kind: "reconciled", status: "completed" });
    expect(attempts).toBe(2);
  });

  test("retries an atomic reconciliation batch after SQLITE_LOCKED", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    const originalClient = db.$client;
    const originalBatch = originalClient.batch.bind(originalClient);
    let attempts = 0;
    const retryingClient = new Proxy(originalClient, {
      get(target, property, receiver) {
        if (property === "batch") {
          return async (...args: Parameters<typeof originalClient.batch>) => {
            attempts++;
            if (attempts === 1) {
              throw Object.assign(new Error("database locked"), { code: "SQLITE_LOCKED" });
            }
            return originalBatch(...args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const retryingDatabase = new Proxy(db, {
      get(target, property, receiver) {
        return property === "$client" ? retryingClient : Reflect.get(target, property, receiver);
      },
    });

    await expect(
      reconcileTerminalRefreshJob(job.jobId, job.runId, "completed", undefined, retryingDatabase),
    ).resolves.toMatchObject({ kind: "reconciled", status: "completed" });
    expect(attempts).toBe(2);
  });

  test("does not retry an Error without an explicit SQLite conflict code", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    const failure = new Error("database operation failed");
    const batch = vi.spyOn(db.$client, "batch").mockRejectedValue(failure);

    try {
      await expect(reconcileTerminalRefreshJob(job.jobId, job.runId, "completed")).rejects.toBe(
        failure,
      );
      expect(batch).toHaveBeenCalledTimes(1);
    } finally {
      batch.mockRestore();
    }
  });

  test("uses the reconciliation CAS across independent database connections", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    const url = process.env.TURSO_DATABASE_URL;
    if (!url) throw new Error("isolated test database URL is missing");
    const clientA = createClient({ url });
    const clientB = createClient({ url });
    const databaseA = drizzle({ client: clientA, schema });
    const databaseB = drizzle({ client: clientB, schema });

    try {
      const initialRevision = (
        await db.select().from(refreshJobs).where(eq(refreshJobs.id, job.jobId))
      )[0]!.revision;
      const results = await Promise.all([
        reconcileTerminalRefreshJob(job.jobId, job.runId, "completed", undefined, databaseA),
        reconcileTerminalRefreshJob(job.jobId, job.runId, "completed", undefined, databaseB),
      ]);

      expect(results.filter((result) => result.kind === "reconciled")).toHaveLength(1);
      expect(
        results.filter((result) => result.kind === "changed" || result.kind === "wrong_state"),
      ).toHaveLength(1);
      const saved = (await db.select().from(refreshJobs).where(eq(refreshJobs.id, job.jobId)))[0];
      expect(saved?.status).toBe("completed");
      expect(saved?.revision).toBe(initialRevision + 1);
      expect(
        (await db.select().from(refreshJobSlot).where(eq(refreshJobSlot.id, 1)))[0]?.ownerId,
      ).toBeNull();
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  test("reports changed when the atomic reconciliation slot release loses its fence", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    const batch = vi
      .spyOn(db.$client, "batch")
      .mockResolvedValue([
        { rowsAffected: 0 },
        { rowsAffected: 0 },
        { rowsAffected: 1 },
        { rowsAffected: 0 },
      ] as never);
    try {
      await expect(reconcileTerminalRefreshJob(job.jobId, job.runId, "completed")).resolves.toEqual(
        { kind: "changed" },
      );
    } finally {
      batch.mockRestore();
    }
  });

  test("reports changed when terminal job update returns no affected-row count", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    const batch = vi
      .spyOn(db.$client, "batch")
      .mockResolvedValue([
        { rowsAffected: 0 },
        { rowsAffected: 0 },
        {},
        { rowsAffected: 1 },
      ] as never);
    try {
      await expect(reconcileTerminalRefreshJob(job.jobId, job.runId, "completed")).resolves.toEqual(
        { kind: "changed" },
      );
    } finally {
      batch.mockRestore();
    }
  });

  test("reports changed when slot release returns no affected-row count", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    const batch = vi
      .spyOn(db.$client, "batch")
      .mockResolvedValue([
        { rowsAffected: 0 },
        { rowsAffected: 0 },
        { rowsAffected: 1 },
        {},
      ] as never);
    try {
      await expect(reconcileTerminalRefreshJob(job.jobId, job.runId, "completed")).resolves.toEqual(
        { kind: "changed" },
      );
    } finally {
      batch.mockRestore();
    }
  });

  test("refuses release when the stored snapshot content or order is inconsistent", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    await db
      .update(refreshJobs)
      .set({ sourceIds: JSON.stringify([...SOURCE_IDS].reverse()) })
      .where(eq(refreshJobs.id, job.jobId));

    const result = await reconcileTerminalRefreshJob(job.jobId, job.runId, "completed");

    expect(result).toEqual({ kind: "unsafe_checkpoint" });
    expect(
      (await db.select().from(refreshJobs).where(eq(refreshJobs.id, job.jobId)))[0]?.status,
    ).toBe("needs_reconciliation");
  });

  test("accepts a valid persisted snapshot from an older registry version", async () => {
    const job = await heldJob();
    const historicalIds = SOURCE_IDS.map((_, index) => `historic-source-${index}`);
    await db
      .update(refreshJobs)
      .set({ sourceIds: JSON.stringify(historicalIds) })
      .where(eq(refreshJobs.id, job.jobId));
    for (const [ordinal, sourceId] of historicalIds.entries()) {
      await db
        .update(refreshJobSources)
        .set({ sourceId })
        .where(and(eq(refreshJobSources.jobId, job.jobId), eq(refreshJobSources.ordinal, ordinal)));
    }
    await markAllSourcesInvalidated(job.jobId);

    const result = await reconcileTerminalRefreshJob(job.jobId, job.runId, "completed");

    expect(result).toMatchObject({ kind: "reconciled", status: "completed" });
  });

  test("refuses release when source ordinals no longer match the snapshot order", async () => {
    const job = await heldJob();
    await markAllSourcesInvalidated(job.jobId);
    await db
      .update(refreshJobSources)
      .set({ ordinal: 0 })
      .where(eq(refreshJobSources.jobId, job.jobId));

    const result = await reconcileTerminalRefreshJob(job.jobId, job.runId, "completed");

    expect(result).toEqual({ kind: "unsafe_checkpoint" });
    expect(
      (await db.select().from(refreshJobs).where(eq(refreshJobs.id, job.jobId)))[0]?.status,
    ).toBe("needs_reconciliation");
  });

  test.each(["pending", "running", "result_ready", "unknown"] as const)(
    "does not finalize or release the slot while a candidate batch is %s",
    async (status) => {
      const job = await heldJob();
      await markAllSourcesInvalidated(job.jobId);
      const now = new Date().toISOString();
      await db.insert(refreshJobBatches).values({
        id: `batch-${job.jobId}`,
        jobId: job.jobId,
        ordinal: 0,
        candidateIdsJson: "[]",
        scoringSignature: "signature-v1",
        status,
        resultJson: status === "result_ready" ? "[]" : null,
        attemptCount: 0,
        errorCode: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      });

      const result = await reconcileTerminalRefreshJob(job.jobId, job.runId, "completed");

      expect(result).toEqual({ kind: "unsafe_candidate_batch" });
      expect(
        (await db.select().from(refreshJobs).where(eq(refreshJobs.id, job.jobId)))[0]?.status,
      ).toBe("needs_reconciliation");
      expect(
        (await db.select().from(refreshJobSlot).where(eq(refreshJobSlot.id, 1)))[0]?.ownerId,
      ).toBe(job.jobId);
      expect(
        (
          await db.select().from(refreshJobSources).where(eq(refreshJobSources.jobId, job.jobId))
        ).every((source) => source.status === "invalidated"),
      ).toBe(true);
    },
  );
});
