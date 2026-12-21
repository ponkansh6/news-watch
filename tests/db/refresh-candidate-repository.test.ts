import { createHash } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import * as schema from "@/lib/db/schema";
import {
  claimRefreshSource,
  markRefreshSourceUnknown,
  recordAdapterStart,
  recoverRefreshSource,
  startAggregateJob,
} from "@/lib/db/repository/refresh-job-repository";
import {
  claimCandidateBatch,
  deferCandidateBatchForRateLimit,
  freezeNextCandidateBatch,
  getRefreshArticleProgress,
  getBatchCandidates,
  getCandidateBatch,
  listCandidateBatches,
  listRefreshJobCandidates,
  markCandidateBatchFailed,
  markCandidateBatchSaved,
  markCandidateBatchUnknown,
  retryFailedCandidateBatch,
  recoverUnknownCandidateBatch,
  stageRefreshCandidates,
  storeCandidateBatchResult,
  summarizePendingCandidateSignatures,
} from "@/lib/db/repository/refresh-candidate-repository";
import {
  refreshJobBatches,
  refreshJobCandidates,
  refreshJobSlot,
  refreshJobs,
  refreshJobSources,
} from "@/lib/db/schema";
import { SOURCE_IDS } from "@/lib/news/registry";

const jobs: string[] = [];
const sourceAttempts = new Map<string, number>();

async function newJob() {
  const started = await startAggregateJob();
  if (started.kind !== "created" || !started.job || !started.executionToken) {
    throw new Error("could not create aggregate job for test");
  }
  jobs.push(started.job.id);
  await db.update(refreshJobs).set({ status: "running" }).where(eq(refreshJobs.id, started.job.id));
  return { id: started.job.id, token: started.executionToken };
}

function candidate(index: number, sourceId = SOURCE_IDS[0]!) {
  return {
    sourceId,
    contentHash: `hash-${index}`,
    scoringSignature: "signature-v1",
    payload: {
      title: `title-${index}`,
      description: `description-${index}`,
      url: `https://example.com/${index}`,
      publishedAt: "2026-01-01T00:00:00.000Z",
    },
  };
}

async function stageCandidates(
  job: { id: string; token: string },
  sourceId: (typeof SOURCE_IDS)[number],
  candidates: Parameters<typeof stageRefreshCandidates>[3],
  resultCount?: number,
) {
  const key = `${job.id}:${sourceId}`;
  let attemptCount = sourceAttempts.get(key);
  if (attemptCount === undefined) {
    const claim = await claimRefreshSource(job.id, job.token, sourceId);
    if (!claim) throw new Error("source_claim_failed");
    attemptCount = claim.attemptCount;
    sourceAttempts.set(key, attemptCount);
    if (!(await recordAdapterStart(job.id, job.token, sourceId, attemptCount))) {
      throw new Error("source_start_failed");
    }
  }
  return stageRefreshCandidates(job.id, job.token, sourceId, candidates, {
    sourceAttemptCount: attemptCount,
    resultCount: resultCount ?? candidates.length,
  });
}

afterEach(async () => {
  if (jobs.length) await db.delete(refreshJobs).where(inArray(refreshJobs.id, jobs));
  jobs.length = 0;
  sourceAttempts.clear();
  await db.delete(refreshJobSlot).where(eq(refreshJobSlot.id, 1));
});

describe("refresh candidate repository", () => {
  test("commits staged candidates and the source saved checkpoint atomically", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    await stageCandidates(job, sourceId, [candidate(1, sourceId)], 1);

    const [source] = await db
      .select()
      .from(refreshJobSources)
      .where(eq(refreshJobSources.jobId, job.id));
    expect(source).toMatchObject({ status: "saved", resultCount: 1 });
    expect(await listRefreshJobCandidates(job.id, job.token)).toHaveLength(1);
  });

  test("rebuilds the URL map after owner handoff and resumes from the saved checkpoint", async () => {
    const originalOwner = await newJob();
    const firstSource = SOURCE_IDS[0]!;
    const secondSource = SOURCE_IDS[1]!;
    await stageCandidates(originalOwner, firstSource, [candidate(1, firstSource)]);

    const resumedToken = "resumed-owner-token";
    const resumedTokenHash = createHash("sha256").update(resumedToken).digest("hex");
    await db
      .update(refreshJobs)
      .set({ ownerTokenHash: resumedTokenHash })
      .where(eq(refreshJobs.id, originalOwner.id));
    await db
      .update(refreshJobSlot)
      .set({ ownerTokenHash: resumedTokenHash })
      .where(eq(refreshJobSlot.id, 1));

    const resumedOwner = { id: originalOwner.id, token: resumedToken };
    const duplicate = candidate(2, secondSource);
    duplicate.payload.url = "https://example.com/1";
    const unique = candidate(3, secondSource);
    const result = await stageCandidates(resumedOwner, secondSource, [duplicate, unique]);

    await expect(
      stageRefreshCandidates(
        originalOwner.id,
        originalOwner.token,
        SOURCE_IDS[2]!,
        [candidate(4, SOURCE_IDS[2]!)],
        { sourceAttemptCount: 0 },
      ),
    ).rejects.toThrow("refresh_job_not_owned");

    const rows = await listRefreshJobCandidates(originalOwner.id, resumedToken);
    expect(result).toEqual({ inserted: 1, merged: 1 });
    expect(rows.map((row) => row.ordinal)).toEqual([0, 1]);
    expect(JSON.parse(rows[0]!.sourceIdsJson)).toEqual([firstSource, secondSource]);
    expect(rows[0]?.representativeSourceId).toBe(firstSource);

    const [storedJob] = await db
      .select({ currentSourceId: refreshJobs.currentSourceId })
      .from(refreshJobs)
      .where(eq(refreshJobs.id, originalOwner.id));
    const [sourceCheckpoint] = await db
      .select({ status: refreshJobSources.status, resultCount: refreshJobSources.resultCount })
      .from(refreshJobSources)
      .where(
        and(
          eq(refreshJobSources.jobId, originalOwner.id),
          eq(refreshJobSources.sourceId, secondSource),
        ),
      );
    expect(storedJob?.currentSourceId).toBe(secondSource);
    expect(sourceCheckpoint).toMatchObject({ status: "saved", resultCount: 2 });
  });

  test("rejects a late source result after an automatic recovery fenced its attempt", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const stale = await claimRefreshSource(job.id, job.token, sourceId);
    expect(stale).not.toBeNull();
    expect(await recordAdapterStart(job.id, job.token, sourceId, stale!.attemptCount)).toBe(true);
    expect(
      await markRefreshSourceUnknown(
        job.id,
        job.token,
        sourceId,
        "fetch_unknown",
        stale!.attemptCount,
      ),
    ).toBe(true);
    expect(
      await recoverRefreshSource(job.id, job.token, sourceId, stale!.attemptCount),
    ).toMatchObject({ kind: "retry" });

    const current = await claimRefreshSource(job.id, job.token, sourceId);
    expect(current?.attemptCount).toBe(stale!.attemptCount + 1);
    expect(await recordAdapterStart(job.id, job.token, sourceId, current!.attemptCount)).toBe(true);
    await expect(
      stageRefreshCandidates(job.id, job.token, sourceId, [candidate(9, sourceId)], {
        resultCount: 1,
        sourceAttemptCount: stale!.attemptCount,
      }),
    ).rejects.toThrow("refresh_source_attempt_fenced");
    expect(await listRefreshJobCandidates(job.id, job.token)).toEqual([]);
  });

  test("deduplicates canonical URLs and records every source with stable representative", async () => {
    const job = await newJob();
    const firstSource = SOURCE_IDS[0]!;
    const secondSource = SOURCE_IDS[1]!;
    await stageCandidates(job, firstSource, [candidate(1, firstSource)]);
    const duplicate = candidate(2, secondSource);
    duplicate.scoringSignature = "signature-v2";
    Object.assign(duplicate.payload, { preferenceSection: "new profile content" });
    duplicate.payload.url = "https://EXAMPLE.com:443/1";
    const result = await stageCandidates(job, secondSource, [duplicate]);

    const rows = await listRefreshJobCandidates(job.id, job.token);
    expect(result).toEqual({ inserted: 0, merged: 1 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.representativeSourceId).toBe(firstSource);
    expect(JSON.parse(rows[0]!.sourceIdsJson)).toEqual([firstSource, secondSource]);
    expect(rows[0]?.scoringSignature).toBe("signature-v1");
    expect(JSON.parse(rows[0]!.payloadJson)).not.toHaveProperty("preferenceSection");
    expect(rows[0]?.contentHash).toBe("hash-1");
  });

  test("replaces a legacy unknown representative with the highest-priority pending source", async () => {
    const job = await newJob();
    const firstSource = SOURCE_IDS[0]!;
    const incomingSource = SOURCE_IDS[1]!;
    await stageCandidates(job, firstSource, [candidate(1, firstSource)]);
    const [stored] = await db
      .select()
      .from(refreshJobCandidates)
      .where(eq(refreshJobCandidates.jobId, job.id));
    expect(stored).toBeDefined();
    await db
      .update(refreshJobCandidates)
      .set({ representativeSourceId: "legacy-unknown-source" })
      .where(eq(refreshJobCandidates.id, stored!.id));

    const incoming = candidate(2, incomingSource);
    incoming.payload.url = "https://example.com/1";
    incoming.payload.title = "preferred source title";
    await stageCandidates(job, incomingSource, [incoming]);

    const [merged] = await db
      .select()
      .from(refreshJobCandidates)
      .where(eq(refreshJobCandidates.id, stored!.id));
    expect(merged?.representativeSourceId).toBe(incomingSource);
    expect(JSON.parse(merged!.payloadJson)).toMatchObject({ title: "preferred source title" });
    expect(JSON.parse(merged!.sourceIdsJson)).toEqual([firstSource, incomingSource]);
  });

  test("merges a shared URL and enforces each source budget during concurrent staging", async () => {
    const job = await newJob();
    const firstSource = SOURCE_IDS[0]!;
    const secondSource = SOURCE_IDS[1]!;
    const firstClaim = await claimRefreshSource(job.id, job.token, firstSource);
    const secondClaim = await claimRefreshSource(job.id, job.token, secondSource);
    expect(firstClaim?.attemptCount).toBe(1);
    expect(secondClaim?.attemptCount).toBe(1);
    expect(await recordAdapterStart(job.id, job.token, firstSource, firstClaim!.attemptCount)).toBe(
      true,
    );
    expect(
      await recordAdapterStart(job.id, job.token, secondSource, secondClaim!.attemptCount),
    ).toBe(true);

    const inputsFor = (sourceId: typeof firstSource, offset: number) => [
      {
        ...candidate(offset, sourceId),
        payload: { ...candidate(offset, sourceId).payload, url: "https://EXAMPLE.com:443/shared" },
      },
      ...Array.from({ length: 49 }, (_, index) => candidate(offset + index + 1, sourceId)),
    ];
    const firstClient = createClient({ url: process.env.TURSO_DATABASE_URL! });
    const secondClient = createClient({ url: process.env.TURSO_DATABASE_URL! });
    // Concurrent writers must be able to commit while the other connection has
    // completed reads; rollback-journal mode can make a reader block that commit.
    const journalMode = await firstClient.execute("PRAGMA journal_mode=WAL");
    expect(String(journalMode.rows[0]?.journal_mode)).toBe("wal");
    const firstDb = drizzle({ client: firstClient, schema });
    const secondDb = drizzle({ client: secondClient, schema });
    let firstResult: Awaited<ReturnType<typeof stageRefreshCandidates>>;
    let secondResult: Awaited<ReturnType<typeof stageRefreshCandidates>>;
    try {
      const stageResults = await Promise.allSettled([
        stageRefreshCandidates(
          job.id,
          job.token,
          firstSource,
          inputsFor(firstSource, 0),
          { sourceAttemptCount: firstClaim!.attemptCount, resultCount: 50 },
          firstDb,
        ),
        stageRefreshCandidates(
          job.id,
          job.token,
          secondSource,
          inputsFor(secondSource, 100),
          { sourceAttemptCount: secondClaim!.attemptCount, resultCount: 50 },
          secondDb,
        ),
      ]);
      const firstOutcome = stageResults[0]!;
      const secondOutcome = stageResults[1]!;
      if (firstOutcome.status === "rejected") throw firstOutcome.reason;
      if (secondOutcome.status === "rejected") throw secondOutcome.reason;
      firstResult = firstOutcome.value;
      secondResult = secondOutcome.value;
    } finally {
      await Promise.all([firstClient.close(), secondClient.close()]);
    }

    expect(firstResult.inserted + firstResult.merged).toBe(50);
    expect(secondResult.inserted + secondResult.merged).toBe(50);
    const rows = await listRefreshJobCandidates(job.id, job.token);
    expect(rows).toHaveLength(99);
    expect(rows.map((row) => row.ordinal)).toEqual(Array.from({ length: 99 }, (_, i) => i));
    const shared = rows.find((row) => row.normalizedUrl === "https://example.com/shared");
    expect(shared?.representativeSourceId).toBe(firstSource);
    expect(JSON.parse(shared!.sourceIdsJson)).toEqual([firstSource, secondSource]);
    const checkpoints = await db
      .select({
        sourceId: refreshJobSources.sourceId,
        status: refreshJobSources.status,
        resultCount: refreshJobSources.resultCount,
      })
      .from(refreshJobSources)
      .where(eq(refreshJobSources.jobId, job.id));
    expect(checkpoints).toHaveLength(SOURCE_IDS.length);
    expect(checkpoints.filter((row) => row.status === "saved")).toHaveLength(2);
    expect(checkpoints.filter((row) => row.resultCount === 50)).toHaveLength(2);
  });

  test("updates the transaction-local URL map for duplicates within one input", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const first = candidate(1, sourceId);
    const duplicate = candidate(2, sourceId);
    duplicate.payload.url = "https://EXAMPLE.com:443/1";
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    try {
      const result = await stageCandidates(job, sourceId, [first, duplicate]);
      const rows = await listRefreshJobCandidates(job.id, job.token);
      expect(result).toEqual({ inserted: 1, merged: 1 });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        ordinal: 0,
        representativeSourceId: sourceId,
        payloadJson: JSON.stringify(first.payload),
      });
      const metric = info.mock.calls
        .filter(([prefix]) => prefix === "[aggregate-collection-stage-metric]")
        .map(([, event]) => JSON.parse(String(event)) as Record<string, unknown>)
        .find((event) => event.sourceId === sourceId);
      expect(metric).toMatchObject({
        candidateCount: 2,
        inserted: 1,
        merged: 1,
        existingCandidateReads: 1,
        maxOrdinalReads: 1,
      });
    } finally {
      info.mockRestore();
    }
  });

  test.each([0, 1, 50])(
    "keeps candidate lookup query counts constant for %i staged candidates",
    async (count) => {
      const job = await newJob();
      const sourceId = SOURCE_IDS[0]!;
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

      try {
        const result = await stageCandidates(
          job,
          sourceId,
          Array.from({ length: count }, (_, index) => candidate(index, sourceId)),
        );
        const rows = await listRefreshJobCandidates(job.id, job.token);
        expect(result).toEqual({ inserted: count, merged: 0 });
        expect(rows).toHaveLength(count);
        expect(rows.map((row) => row.ordinal)).toEqual(Array.from({ length: count }, (_, i) => i));

        const metric = info.mock.calls
          .filter(([prefix]) => prefix === "[aggregate-collection-stage-metric]")
          .map(([, event]) => JSON.parse(String(event)) as Record<string, unknown>)
          .find((event) => event.sourceId === sourceId);
        expect(metric).toMatchObject({
          candidateCount: count,
          inserted: count,
          merged: 0,
          existingCandidateReads: 1,
          maxOrdinalReads: 1,
        });
      } finally {
        info.mockRestore();
      }
    },
  );

  test.each([0, 0.5, 1])(
    "preserves nine-source provenance and ordinals with %i cross-source duplicate ratio",
    async (duplicateRatio) => {
      const job = await newJob();
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      const expectedByUrl = new Map<string, string[]>();

      try {
        for (const [sourceIndex, sourceId] of SOURCE_IDS.entries()) {
          const inputs = Array.from({ length: 50 }, (_, index) => {
            const input = candidate(sourceIndex * 50 + index, sourceId);
            const urlIndex =
              sourceIndex === 0 || (sourceIndex > 0 && index < 50 * duplicateRatio)
                ? 10_000 + index
                : 20_000 + sourceIndex * 50 + index;
            input.payload.url = `https://example.com/${urlIndex}`;
            const sources = expectedByUrl.get(input.payload.url) ?? [];
            if (!sources.includes(sourceId)) sources.push(sourceId);
            expectedByUrl.set(input.payload.url, sources);
            return input;
          });
          await stageCandidates(job, sourceId, inputs);
        }

        const rows = await listRefreshJobCandidates(job.id, job.token);
        expect(rows).toHaveLength(expectedByUrl.size);
        expect(rows.map((row) => row.ordinal)).toEqual(
          Array.from({ length: rows.length }, (_, index) => index),
        );
        for (const row of rows) {
          const expectedSources = expectedByUrl.get(row.normalizedUrl);
          expect(JSON.parse(row.sourceIdsJson)).toEqual(expectedSources);
          expect(row.representativeSourceId).toBe(expectedSources?.[0]);
        }

        const stageMetrics = info.mock.calls
          .filter(([prefix]) => prefix === "[aggregate-collection-stage-metric]")
          .map(([, event]) => JSON.parse(String(event)) as Record<string, unknown>);
        expect(stageMetrics).toHaveLength(SOURCE_IDS.length);
        expect(
          stageMetrics.every(
            (metric) => metric.existingCandidateReads === 1 && metric.maxOrdinalReads === 1,
          ),
        ).toBe(true);
      } finally {
        info.mockRestore();
      }
    },
  );

  test("rolls back candidate writes and the source checkpoint when a later insert fails", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const first = candidate(1, sourceId);
    const rejected = candidate(2, sourceId);
    rejected.payload.url = "https://example.com/rollback-fixture";
    await db.run(
      sql.raw(
        `CREATE TRIGGER fail_candidate_insert BEFORE INSERT ON refresh_job_candidates WHEN NEW.job_id = '${job.id}' AND NEW.normalized_url = '${rejected.payload.url}' BEGIN SELECT RAISE(ABORT, 'fixture_abort'); END`,
      ),
    );
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      await expect(stageCandidates(job, sourceId, [first, rejected])).rejects.toThrow();
      const stageMetrics = info.mock.calls
        .filter(([prefix]) => prefix === "[aggregate-collection-stage-metric]")
        .map(([, event]) => JSON.parse(String(event)) as Record<string, unknown>);
      expect(stageMetrics).toHaveLength(1);
      expect(stageMetrics[0]).toMatchObject({
        existingCandidateReads: 1,
        maxOrdinalReads: 1,
        outcome: "failed",
      });
      expect(await listRefreshJobCandidates(job.id, job.token)).toEqual([]);
      const [source] = await db
        .select()
        .from(refreshJobSources)
        .where(eq(refreshJobSources.jobId, job.id));
      expect(source?.status).toBe("executing");
      const [storedJob] = await db
        .select({ currentSourceId: refreshJobs.currentSourceId })
        .from(refreshJobs)
        .where(eq(refreshJobs.id, job.id));
      // Source claim is committed before staging; the failed staging transaction
      // must leave it executing at this source, without saving its checkpoint.
      expect(storedJob?.currentSourceId).toBe(sourceId);
    } finally {
      await db.run(sql.raw("DROP TRIGGER IF EXISTS fail_candidate_insert"));
      info.mockRestore();
    }
  });

  test("counts unique candidates by persisted state and waits for every source", async () => {
    const job = await newJob();
    const firstSource = SOURCE_IDS[0]!;
    const secondSource = SOURCE_IDS[1]!;
    await stageCandidates(job, firstSource, [candidate(1, firstSource), candidate(2, firstSource)]);
    const duplicate = candidate(3, secondSource);
    duplicate.payload.url = "https://EXAMPLE.com:443/1";
    await stageCandidates(job, secondSource, [duplicate]);

    expect(await getRefreshArticleProgress(job.id)).toEqual({
      candidateTotal: 2,
      savedCount: 0,
      failedCount: 0,
      collectionComplete: false,
    });

    const [firstCandidate, secondCandidate] = await listRefreshJobCandidates(job.id, job.token);
    await db
      .update(refreshJobCandidates)
      .set({ status: "saved" })
      .where(eq(refreshJobCandidates.id, firstCandidate!.id));
    await db
      .update(refreshJobCandidates)
      .set({ status: "failed" })
      .where(eq(refreshJobCandidates.id, secondCandidate!.id));
    await db
      .update(refreshJobSources)
      .set({ status: "saved" })
      .where(eq(refreshJobSources.jobId, job.id));

    expect(await getRefreshArticleProgress(job.id)).toEqual({
      candidateTotal: 2,
      savedCount: 1,
      failedCount: 1,
      collectionComplete: true,
    });
  });

  test("distinguishes a missing job from a zero-source job and terminal empty jobs", async () => {
    const job = await newJob();
    await db.delete(refreshJobSources).where(eq(refreshJobSources.jobId, job.id));

    expect(await getRefreshArticleProgress(job.id)).toEqual({
      candidateTotal: 0,
      savedCount: 0,
      failedCount: 0,
      collectionComplete: false,
    });
    expect(await getRefreshArticleProgress("missing-job")).toBeNull();

    await db.update(refreshJobs).set({ status: "completed" }).where(eq(refreshJobs.id, job.id));
    expect(await getRefreshArticleProgress(job.id)).toEqual({
      candidateTotal: 0,
      savedCount: 0,
      failedCount: 0,
      collectionComplete: true,
    });
  });

  test.each([0, 1, 49, 50, 51])(
    "freezes an immutable full/tail batch for %i candidates",
    async (count) => {
      const job = await newJob();
      const firstSource = SOURCE_IDS[0]!;
      const firstCount = Math.min(count, 50);
      await stageCandidates(
        job,
        firstSource,
        Array.from({ length: firstCount }, (_, i) => candidate(i, firstSource)),
      );
      if (count > firstCount) {
        const secondSource = SOURCE_IDS[1]!;
        await stageCandidates(
          job,
          secondSource,
          Array.from({ length: count - firstCount }, (_, i) =>
            candidate(firstCount + i, secondSource),
          ),
        );
      }
      const early = await freezeNextCandidateBatch(job.id, job.token, "signature-v1");
      if (count < 50) expect(early).toBeNull();
      else expect(JSON.parse(early!.candidateIdsJson)).toHaveLength(50);

      const tail = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
      const expectedTail = count === 51 ? 1 : count < 50 ? count : 0;
      expect(tail ? JSON.parse(tail.candidateIdsJson) : []).toHaveLength(expectedTail);
      const batches = await db
        .select()
        .from(refreshJobBatches)
        .where(eq(refreshJobBatches.jobId, job.id));
      expect(batches.map((batch) => JSON.parse(batch.candidateIdsJson).length)).toEqual(
        count === 51 ? [50, 1] : count === 50 ? [50] : count ? [count] : [],
      );
    },
  );

  test.each([250, 1000])(
    "aggregates and freezes %i candidates in batches of at most 50",
    async (count) => {
      const job = await newJob();
      const now = new Date().toISOString();
      const rows = Array.from({ length: count }, (_, ordinal) => ({
        id: `bulk-${job.id}-${ordinal}`,
        jobId: job.id,
        normalizedUrl: `https://example.com/bulk-${ordinal}`,
        payloadJson: JSON.stringify({ title: `title-${ordinal}` }),
        contentHash: `bulk-hash-${ordinal}`,
        scoringSignature: "signature-v1",
        representativeSourceId: SOURCE_IDS[0]!,
        sourceIdsJson: JSON.stringify([SOURCE_IDS[0]!]),
        ordinal,
        status: "pending" as const,
        batchId: null,
        errorCode: null,
        createdAt: now,
        updatedAt: now,
      }));
      for (let offset = 0; offset < rows.length; offset += 50) {
        await db.insert(refreshJobCandidates).values(rows.slice(offset, offset + 50));
      }

      expect(await summarizePendingCandidateSignatures(job.id, job.token)).toEqual([
        { scoringSignature: "signature-v1", candidateCount: count, firstOrdinal: 0 },
      ]);
      const frozenIds = new Set<string>();
      const frozenSizes: number[] = [];
      while (true) {
        const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
        if (!batch) break;
        const ids = JSON.parse(batch.candidateIdsJson) as string[];
        frozenSizes.push(ids.length);
        ids.forEach((id) => frozenIds.add(id));
      }

      expect(frozenIds.size).toBe(count);
      expect(frozenSizes).toEqual(Array.from({ length: count / 50 }, () => 50));
    },
  );

  test("rejects a stale execution token when freezing candidates", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1)]);

    await expect(
      freezeNextCandidateBatch(job.id, "stale-token", "signature-v1", true),
    ).rejects.toThrow("refresh_job_not_owned");
    expect(
      await db.select().from(refreshJobBatches).where(eq(refreshJobBatches.jobId, job.id)),
    ).toEqual([]);
    expect(await listRefreshJobCandidates(job.id, job.token, ["pending"])).toHaveLength(1);
  });

  test("summarizes pending signatures in first-candidate order without changing candidate order", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1), candidate(2)]);
    await stageCandidates(job, SOURCE_IDS[1]!, [
      { ...candidate(3, SOURCE_IDS[1]!), scoringSignature: "signature-v2" },
    ]);

    expect(await summarizePendingCandidateSignatures(job.id, job.token)).toEqual([
      { scoringSignature: "signature-v1", candidateCount: 2, firstOrdinal: 0 },
      { scoringSignature: "signature-v2", candidateCount: 1, firstOrdinal: 2 },
    ]);
    await expect(summarizePendingCandidateSignatures(job.id, "wrong-token")).rejects.toThrow(
      "not_owned",
    );
  });

  test("defaults a missing first ordinal to zero in the pending signature summary", async () => {
    const job = await newJob();
    const realSelect = db.select.bind(db) as (...args: unknown[]) => unknown;
    let calls = 0;
    const aggregateQuery = {
      from: () => aggregateQuery,
      where: () => aggregateQuery,
      groupBy: () => aggregateQuery,
      orderBy: async () => [
        { scoringSignature: "signature-v1", candidateCount: 1, firstOrdinal: null },
      ],
    };
    const select = vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      calls++;
      return calls === 1 ? realSelect(...args) : aggregateQuery;
    }) as never);
    try {
      await expect(summarizePendingCandidateSignatures(job.id, job.token)).resolves.toEqual([
        { scoringSignature: "signature-v1", candidateCount: 1, firstOrdinal: 0 },
      ]);
    } finally {
      select.mockRestore();
    }
  });

  test("rolls back batch insertion when a conditional membership update returns an incomplete set", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1), candidate(2)]);
    const candidates = await listRefreshJobCandidates(job.id, job.token, ["pending"]);
    const ignoredId = candidates[1]!.id;
    await db.run(
      sql.raw(
        `CREATE TRIGGER ignore_candidate_batch_update BEFORE UPDATE OF status ON refresh_job_candidates WHEN OLD.id = '${ignoredId}' BEGIN SELECT RAISE(IGNORE); END`,
      ),
    );

    try {
      await expect(
        freezeNextCandidateBatch(job.id, job.token, "signature-v1", true),
      ).rejects.toThrow("candidate_batch_membership_update_mismatch");
    } finally {
      await db.run(sql.raw("DROP TRIGGER IF EXISTS ignore_candidate_batch_update"));
    }

    expect(
      await db.select().from(refreshJobBatches).where(eq(refreshJobBatches.jobId, job.id)),
    ).toEqual([]);
    expect(await listRefreshJobCandidates(job.id, job.token, ["pending"])).toHaveLength(2);
  });

  test("claims once and persists validated results before idempotent completion", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1), candidate(2)]);
    const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
    expect(batch).not.toBeNull();
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      status: "running",
      attemptCount: 1,
    });
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).toBeNull();
    const candidates = await getBatchCandidates(job.id, job.token, batch!.id);
    const result = Object.fromEntries(candidates.map((row) => [row.id, { score: 1 }]));
    await expect(
      storeCandidateBatchResult(job.id, job.token, batch!.id, { unknown: {} }, 1),
    ).rejects.toThrow("ids_mismatch");
    expect(await storeCandidateBatchResult(job.id, job.token, batch!.id, result, 1)).toBe(true);
    expect((await getCandidateBatch(job.id, job.token, batch!.id))?.status).toBe("result_ready");
    expect(await markCandidateBatchSaved(job.id, job.token, batch!.id)).toBe(true);
    expect(await markCandidateBatchSaved(job.id, job.token, batch!.id)).toBe(false);
    expect(
      (await listRefreshJobCandidates(job.id, job.token)).every((row) => row.status === "saved"),
    ).toBe(true);
  });

  test("persists separate frozen batch results concurrently without mixing membership", async () => {
    const job = await newJob();
    const firstSource = SOURCE_IDS[0]!;
    const secondSource = SOURCE_IDS[1]!;
    await stageCandidates(
      job,
      firstSource,
      Array.from({ length: 50 }, (_, index) => candidate(index + 1000, firstSource)),
    );
    await stageCandidates(
      job,
      secondSource,
      Array.from({ length: 50 }, (_, index) => candidate(index + 2000, secondSource)),
    );
    const firstBatch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1");
    const secondBatch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1");
    expect(firstBatch).not.toBeNull();
    expect(secondBatch).not.toBeNull();
    await Promise.all([
      claimCandidateBatch(job.id, job.token, firstBatch!.id),
      claimCandidateBatch(job.id, job.token, secondBatch!.id),
    ]);

    const [firstCandidates, secondCandidates] = await Promise.all([
      getBatchCandidates(job.id, job.token, firstBatch!.id),
      getBatchCandidates(job.id, job.token, secondBatch!.id),
    ]);
    const firstResult = Object.fromEntries(firstCandidates.map((row) => [row.id, { score: 1 }]));
    const secondResult = Object.fromEntries(secondCandidates.map((row) => [row.id, { score: 2 }]));
    const stored = await Promise.all([
      storeCandidateBatchResult(job.id, job.token, firstBatch!.id, firstResult, 1),
      storeCandidateBatchResult(job.id, job.token, secondBatch!.id, secondResult, 1),
    ]);
    expect(stored).toEqual([true, true]);

    const saved = await Promise.all([
      markCandidateBatchSaved(job.id, job.token, firstBatch!.id),
      markCandidateBatchSaved(job.id, job.token, secondBatch!.id),
    ]);
    expect(saved).toEqual([true, true]);
    expect((await getCandidateBatch(job.id, job.token, firstBatch!.id))?.status).toBe("saved");
    expect((await getCandidateBatch(job.id, job.token, secondBatch!.id))?.status).toBe("saved");
  });

  test("rejects wrong execution tokens and oversized per-source staging", async () => {
    const job = await newJob();
    await expect(
      stageRefreshCandidates(job.id, "wrong-token", SOURCE_IDS[0]!, [candidate(1)], {
        sourceAttemptCount: 0,
      }),
    ).rejects.toThrow("not_owned");
    await expect(
      stageCandidates(
        job,
        SOURCE_IDS[0]!,
        Array.from({ length: 51 }, (_, i) => candidate(i)),
      ),
    ).rejects.toThrow("budget_exceeded");
    expect(await listRefreshJobCandidates(job.id, job.token)).toEqual([]);
  });

  test("rejects a non-owner across batch reads and state changes", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1)]);
    const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
    expect(batch).not.toBeNull();

    await expect(getCandidateBatch(job.id, "wrong-token", batch!.id)).rejects.toThrow(
      "refresh_job_not_owned",
    );
    await expect(getBatchCandidates(job.id, "wrong-token", batch!.id)).rejects.toThrow(
      "refresh_job_not_owned",
    );
    await expect(claimCandidateBatch(job.id, "wrong-token", batch!.id)).rejects.toThrow(
      "refresh_job_not_owned",
    );
    await expect(
      deferCandidateBatchForRateLimit(job.id, "wrong-token", batch!.id, false),
    ).rejects.toThrow("refresh_job_not_owned");
    await expect(
      storeCandidateBatchResult(job.id, "wrong-token", batch!.id, {}, 1),
    ).rejects.toThrow("refresh_job_not_owned");
    await expect(markCandidateBatchSaved(job.id, "wrong-token", batch!.id)).rejects.toThrow(
      "refresh_job_not_owned",
    );
    await expect(
      markCandidateBatchFailed(job.id, "wrong-token", batch!.id, "temporary_failure"),
    ).rejects.toThrow("refresh_job_not_owned");
    await expect(retryFailedCandidateBatch(job.id, "wrong-token", batch!.id)).rejects.toThrow(
      "refresh_job_not_owned",
    );
    await expect(
      markCandidateBatchUnknown(job.id, "wrong-token", batch!.id, "unknown", 1),
    ).rejects.toThrow("refresh_job_not_owned");
    await expect(recoverUnknownCandidateBatch(job.id, "wrong-token", batch!.id, 2)).rejects.toThrow(
      "refresh_job_not_owned",
    );
  });

  test("enforces the per-source limit cumulatively and rejects terminal jobs", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    await stageCandidates(
      job,
      sourceId,
      Array.from({ length: 50 }, (_, i) => candidate(i, sourceId)),
    );
    await expect(stageCandidates(job, sourceId, [candidate(51, sourceId)])).rejects.toThrow(
      "refresh_source_attempt_fenced",
    );
    await db.update(refreshJobs).set({ status: "completed" }).where(eq(refreshJobs.id, job.id));
    await expect(freezeNextCandidateBatch(job.id, job.token, "signature-v1")).rejects.toThrow(
      "not_active",
    );
  });

  test("rejects malformed staged candidate URLs and unsupported sources", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const sourceClaim = await claimRefreshSource(job.id, job.token, sourceId);
    expect(sourceClaim).not.toBeNull();
    expect(await recordAdapterStart(job.id, job.token, sourceId, sourceClaim!.attemptCount)).toBe(
      true,
    );
    await expect(
      stageRefreshCandidates(job.id, job.token, "unsupported" as never, [], {
        sourceAttemptCount: 1,
      }),
    ).rejects.toThrow("candidate_source_invalid");
    await expect(
      stageRefreshCandidates(
        job.id,
        job.token,
        sourceId,
        [{ ...candidate(1), payload: { url: null } }],
        { sourceAttemptCount: 1 },
      ),
    ).rejects.toThrow("candidate_url_required");
    await expect(
      stageRefreshCandidates(
        job.id,
        job.token,
        sourceId,
        [{ ...candidate(1), payload: { url: "not a valid URL" } }],
        { sourceAttemptCount: 1 },
      ),
    ).rejects.toThrow("candidate_url_invalid");
  });

  test("rejects candidate staging after the refresh job becomes inactive", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const claim = await claimRefreshSource(job.id, job.token, sourceId);
    expect(claim).not.toBeNull();
    expect(await recordAdapterStart(job.id, job.token, sourceId, claim!.attemptCount)).toBe(true);
    await db.update(refreshJobs).set({ status: "completed" }).where(eq(refreshJobs.id, job.id));

    await expect(
      stageRefreshCandidates(job.id, job.token, sourceId, [candidate(1)], {
        sourceAttemptCount: claim!.attemptCount,
        resultCount: 1,
      }),
    ).rejects.toThrow("refresh_job_not_active");
  });

  test("rejects source checkpoint writes after the adapter start evidence is removed", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const claim = await claimRefreshSource(job.id, job.token, sourceId);
    expect(claim).not.toBeNull();
    expect(await recordAdapterStart(job.id, job.token, sourceId, claim!.attemptCount)).toBe(true);
    await db
      .update(refreshJobSources)
      .set({ adapterStartedAt: null })
      .where(and(eq(refreshJobSources.jobId, job.id), eq(refreshJobSources.sourceId, sourceId)));

    await expect(
      stageRefreshCandidates(job.id, job.token, sourceId, [candidate(1)], {
        sourceAttemptCount: claim!.attemptCount,
        resultCount: 1,
      }),
    ).rejects.toThrow("refresh_source_checkpoint_rejected");
  });

  test("rejects staging beyond the per-source candidate budget", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const claim = await claimRefreshSource(job.id, job.token, sourceId);
    expect(claim).not.toBeNull();
    expect(await recordAdapterStart(job.id, job.token, sourceId, claim!.attemptCount)).toBe(true);

    await expect(
      stageRefreshCandidates(
        job.id,
        job.token,
        sourceId,
        Array.from({ length: 51 }, (_, index) => candidate(index, sourceId)),
        { sourceAttemptCount: claim!.attemptCount, resultCount: 51 },
      ),
    ).rejects.toThrow("candidate_source_budget_exceeded");
  });

  test("enforces the per-source budget across multiple staging calls", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const claim = await claimRefreshSource(job.id, job.token, sourceId);
    expect(claim).not.toBeNull();
    expect(await recordAdapterStart(job.id, job.token, sourceId, claim!.attemptCount)).toBe(true);

    await stageRefreshCandidates(job.id, job.token, sourceId, [candidate(1, sourceId)], {
      sourceAttemptCount: claim!.attemptCount,
    });
    await expect(
      stageRefreshCandidates(
        job.id,
        job.token,
        sourceId,
        Array.from({ length: 50 }, (_, index) => candidate(index + 2, sourceId)),
        { sourceAttemptCount: claim!.attemptCount },
      ),
    ).rejects.toThrow("candidate_source_budget_exceeded");
  });

  test("checks the source identity again while persisting candidates", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const otherSourceId = SOURCE_IDS[1]!;
    const claim = await claimRefreshSource(job.id, job.token, sourceId);
    expect(claim).not.toBeNull();
    expect(await recordAdapterStart(job.id, job.token, sourceId, claim!.attemptCount)).toBe(true);

    const changingCandidate = candidate(1, sourceId);
    let sourceReads = 0;
    Object.defineProperty(changingCandidate, "sourceId", {
      get: () => (++sourceReads === 1 ? sourceId : otherSourceId),
    });
    await expect(
      stageRefreshCandidates(job.id, job.token, sourceId, [changingCandidate], {
        sourceAttemptCount: claim!.attemptCount,
      }),
    ).rejects.toThrow("candidate_source_mismatch");
  });

  test("rejects a candidate whose source identity is already mismatched", async () => {
    const job = await newJob();
    const sourceId = SOURCE_IDS[0]!;
    const otherSourceId = SOURCE_IDS[1]!;
    const claim = await claimRefreshSource(job.id, job.token, sourceId);
    expect(claim).not.toBeNull();
    expect(await recordAdapterStart(job.id, job.token, sourceId, claim!.attemptCount)).toBe(true);

    await expect(
      stageRefreshCandidates(job.id, job.token, sourceId, [candidate(1, otherSourceId)], {
        sourceAttemptCount: claim!.attemptCount,
      }),
    ).rejects.toThrow("candidate_source_mismatch");
  });

  test("requires the owning job token when listing batches and candidates", async () => {
    const job = await newJob();

    await expect(listCandidateBatches(job.id, "wrong-token")).rejects.toThrow(
      "refresh_job_not_owned",
    );
    await expect(listRefreshJobCandidates(job.id, "wrong-token")).rejects.toThrow(
      "refresh_job_not_owned",
    );
  });

  test("returns empty results for missing batches and batches without candidates", async () => {
    const job = await newJob();
    expect(await getCandidateBatch(job.id, job.token, "missing")).toBeNull();
    expect(await getBatchCandidates(job.id, job.token, "missing")).toEqual([]);

    const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
    expect(batch).toBeNull();

    const id = "empty-candidate-batch";
    await db.insert(refreshJobBatches).values({
      id,
      jobId: job.id,
      ordinal: 1,
      scoringSignature: "signature-v1",
      candidateIdsJson: "[]",
      status: "pending",
      attemptCount: 0,
      errorCode: null,
      resultJson: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    });
    expect(await getBatchCandidates(job.id, job.token, id)).toEqual([]);
    expect(await listRefreshJobCandidates(job.id, job.token, ["failed"])).toEqual([]);
    expect(await listCandidateBatches(job.id, job.token)).toEqual([
      expect.objectContaining({ id }),
    ]);
  });

  test("rejects batch writes when the owned job is no longer running", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1)]);
    const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
    await db.update(refreshJobs).set({ status: "completed" }).where(eq(refreshJobs.id, job.id));

    await expect(claimCandidateBatch(job.id, job.token, batch!.id)).rejects.toThrow(
      "refresh_job_not_active",
    );
    await expect(
      deferCandidateBatchForRateLimit(job.id, job.token, batch!.id, false),
    ).rejects.toThrow("refresh_job_not_active");
    await expect(storeCandidateBatchResult(job.id, job.token, batch!.id, {}, 1)).rejects.toThrow(
      "refresh_job_not_active",
    );
    await expect(markCandidateBatchSaved(job.id, job.token, batch!.id)).rejects.toThrow(
      "refresh_job_not_active",
    );
    await expect(markCandidateBatchFailed(job.id, job.token, batch!.id, "failed")).rejects.toThrow(
      "refresh_job_not_active",
    );
    await expect(retryFailedCandidateBatch(job.id, job.token, batch!.id)).rejects.toThrow(
      "refresh_job_not_active",
    );
    await expect(
      markCandidateBatchUnknown(job.id, job.token, batch!.id, "unknown"),
    ).rejects.toThrow("refresh_job_not_active");
    await expect(recoverUnknownCandidateBatch(job.id, job.token, batch!.id)).rejects.toThrow(
      "refresh_job_not_active",
    );
  });

  test("retries a failed fixed batch only within its bounded attempt count", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1)]);
    const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).not.toBeNull();
    expect(await markCandidateBatchFailed(job.id, job.token, batch!.id, "temporary_failure")).toBe(
      true,
    );
    expect(await retryFailedCandidateBatch(job.id, job.token, batch!.id)).toBe(true);
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      attemptCount: 2,
    });
    expect(await markCandidateBatchFailed(job.id, job.token, batch!.id, "still_failed")).toBe(true);
    expect(await retryFailedCandidateBatch(job.id, job.token, batch!.id)).toBe(false);
  });

  test("defer for a pre-send rate wait does not consume a scoring attempt", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1)]);
    const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      attemptCount: 1,
    });
    expect(await deferCandidateBatchForRateLimit(job.id, job.token, batch!.id, false)).toBe(true);
    expect(await getCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      status: "pending",
      attemptCount: 0,
    });
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      attemptCount: 1,
    });
    expect(await deferCandidateBatchForRateLimit(job.id, job.token, batch!.id, true)).toBe(true);
    expect(await getCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      status: "pending",
      attemptCount: 1,
    });
  });

  test("recovers an unknown batch at most twice and fences a late previous result", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1)]);
    const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      attemptCount: 1,
    });
    expect(
      await markCandidateBatchUnknown(job.id, job.token, batch!.id, "send_outcome_unknown", 1),
    ).toBe(true);
    expect(await recoverUnknownCandidateBatch(job.id, job.token, batch!.id, 2)).toBe("retry");
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      attemptCount: 2,
    });

    const candidates = await getBatchCandidates(job.id, job.token, batch!.id);
    const result = Object.fromEntries(candidates.map((row) => [row.id, { score: 1 }]));
    expect(await storeCandidateBatchResult(job.id, job.token, batch!.id, result, 1)).toBe(false);
    expect(
      await markCandidateBatchUnknown(job.id, job.token, batch!.id, "late_old_worker", 1),
    ).toBe(false);

    expect(
      await markCandidateBatchUnknown(job.id, job.token, batch!.id, "second_send_unknown", 2),
    ).toBe(true);
    expect(await recoverUnknownCandidateBatch(job.id, job.token, batch!.id, 2)).toBe("failed");
    expect(await getCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      status: "failed",
      attemptCount: 2,
    });
    expect(await recoverUnknownCandidateBatch(job.id, job.token, batch!.id, 2)).toBe(
      "not-claimable",
    );
  });

  test("reports not-claimable when an unknown batch retry loses its conditional update", async () => {
    const job = await newJob();
    await stageCandidates(job, SOURCE_IDS[0]!, [candidate(1)]);
    const batch = await freezeNextCandidateBatch(job.id, job.token, "signature-v1", true);
    expect(await claimCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
      attemptCount: 1,
    });
    expect(await markCandidateBatchUnknown(job.id, job.token, batch!.id, "send_unknown", 1)).toBe(
      true,
    );
    await db.run(
      sql.raw(
        `CREATE TRIGGER ignore_unknown_batch_retry BEFORE UPDATE OF status ON refresh_job_batches WHEN OLD.id = '${batch!.id}' AND NEW.status = 'pending' BEGIN SELECT RAISE(IGNORE); END`,
      ),
    );
    try {
      await expect(recoverUnknownCandidateBatch(job.id, job.token, batch!.id, 2)).resolves.toBe(
        "not-claimable",
      );
      expect(await getCandidateBatch(job.id, job.token, batch!.id)).toMatchObject({
        status: "unknown",
        attemptCount: 1,
      });
    } finally {
      await db.run(sql.raw("DROP TRIGGER IF EXISTS ignore_unknown_batch_retry"));
    }
  });
});
