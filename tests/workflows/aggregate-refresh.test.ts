import { beforeEach, describe, expect, it, vi } from "vitest";
import { SOURCE_IDS, type SourceId } from "@/lib/news/registry";

const mocks = vi.hoisted(() => ({
  bindWorkflowRun: vi.fn(),
  canStartRefreshSource: vi.fn(),
  claimRefreshSource: vi.fn(),
  finishRefreshJob: vi.fn(),
  getOwnedRefreshJob: vi.fn(),
  getRefreshJobSources: vi.fn(),
  isRefreshCacheInvalidationPending: vi.fn(),
  markNeedsReconciliation: vi.fn(),
  markRefreshSourceFailed: vi.fn(),
  markRefreshSourceInvalidated: vi.fn(),
  markRefreshSourceUnknown: vi.fn(),
  recoverRefreshSource: vi.fn(),
  recordAdapterStart: vi.fn(),
  collectRefreshCandidates: vi.fn(),
  persistIdentifiedCandidateBatch: vi.fn(),
  refreshStagedSourceRecency: vi.fn(),
  gcStaleArticles: vi.fn(),
  scoreArticlesById: vi.fn(),
  claimCandidateBatch: vi.fn(),
  deferCandidateBatchForRateLimit: vi.fn(),
  freezeNextCandidateBatch: vi.fn(),
  getBatchCandidates: vi.fn(),
  getCandidateBatch: vi.fn(),
  listCandidateBatches: vi.fn(),
  listRefreshJobCandidates: vi.fn(),
  summarizePendingCandidateSignatures: vi.fn(),
  markCandidateBatchFailed: vi.fn(),
  markCandidateBatchSaved: vi.fn(),
  markCandidateBatchUnknown: vi.fn(),
  recoverUnknownCandidateBatch: vi.fn(),
  retryFailedCandidateBatch: vi.fn(),
  storeCandidateBatchResult: vi.fn(),
  revalidateTag: vi.fn(),
  sleep: vi.fn(),
}));

vi.mock("@/lib/db/repository/refresh-job-repository", () => mocks);
vi.mock("@/lib/db/repository/refresh-candidate-repository", () => mocks);
vi.mock("@/lib/news/fetch-service", () => ({
  collectRefreshCandidates: mocks.collectRefreshCandidates,
  persistIdentifiedCandidateBatch: mocks.persistIdentifiedCandidateBatch,
  refreshStagedSourceRecency: mocks.refreshStagedSourceRecency,
}));
vi.mock("@/app/api/fetch-news/pipeline/maintenance", () => ({
  gcStaleArticles: mocks.gcStaleArticles,
}));
vi.mock("@/lib/llm", () => ({ scoreArticlesById: mocks.scoreArticlesById }));
vi.mock("@/lib/llm/client", () => ({
  geminiLeaseEvidence: (kind: string) => ({ kind, deploymentId: "test-deployment" }),
  GeminiSlotWaitError: class GeminiSlotWaitError extends Error {
    recoverable: boolean;
    retryAfterMs: number | undefined;
    attemptsSent: number;
    constructor(recoverable: boolean, retryAfterMs?: number, attemptsSent = 0) {
      super("wait for Gemini slot");
      this.retryAfterMs = retryAfterMs;
      this.attemptsSent = attemptsSent;
      this.recoverable = recoverable;
    }
  },
}));
vi.mock("next/cache", () => ({
  revalidateTag: mocks.revalidateTag,
  unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
}));
vi.mock("workflow", () => ({
  FatalError: class FatalError extends Error {},
  getWorkflowMetadata: () => ({ workflowRunId: "wrun_test" }),
  sleep: mocks.sleep,
}));

import { SourceFetchError } from "@/lib/news/base/rss-fetcher";
import { GeminiSlotWaitError } from "@/lib/llm/client";
import { aggregateRefreshWorkflow } from "@/workflows/aggregate-refresh";
import {
  collectSourceCandidatesStep,
  freezeCandidateBatchStep,
  invalidateSourceCacheStep,
  getSourceSnapshotStep,
  getFinalSourceSnapshotStep,
  listCandidateBatchesStep,
  listRefreshJobCandidatesStep,
  retryFailedCandidateBatchStep,
  scoreCandidateBatchStep,
  summarizePendingCandidateSignaturesStep,
  registerRunStep,
} from "@/workflows/aggregate-refresh-steps";

function makeSourceRows() {
  return SOURCE_IDS.map((sourceId) => ({
    sourceId,
    status: "pending" as "pending" | "executing" | "saved" | "invalidated" | "failed" | "unknown",
    adapterStartedAt: null as string | null,
    resultCount: null as number | null,
    errorCode: null as string | null,
    attemptCount: 0,
  }));
}

describe("aggregate refresh workflow", () => {
  let sourceRows: ReturnType<typeof makeSourceRows>;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    sourceRows = makeSourceRows();
    mocks.bindWorkflowRun.mockResolvedValue(true);
    mocks.canStartRefreshSource.mockResolvedValue(true);
    mocks.getOwnedRefreshJob.mockResolvedValue({ status: "running" });
    mocks.getRefreshJobSources.mockImplementation(async () =>
      sourceRows.map((row) => ({ ...row })),
    );
    mocks.claimRefreshSource.mockImplementation(
      async (_jobId: string, _token: string, sourceId: SourceId) => {
        const row = sourceRows.find((item) => item.sourceId === sourceId)!;
        if (row.status !== "pending") return null;
        row.status = "executing";
        row.attemptCount += 1;
        return { ...row };
      },
    );
    mocks.recordAdapterStart.mockImplementation(
      async (
        _jobId: string,
        _token: string,
        sourceId: SourceId,
        _attemptCount: number,
        at: string,
      ) => {
        sourceRows.find((row) => row.sourceId === sourceId)!.adapterStartedAt = at;
        return true;
      },
    );
    mocks.collectRefreshCandidates.mockImplementation(
      async (
        sourceId: SourceId,
        _jobId: string,
        _token: string,
        options: {
          beforeAdapterStart: () => Promise<boolean>;
          onAdapterStart: (startedAt: string) => Promise<boolean>;
          sourceAttemptCount: number;
        },
      ) => {
        if (!(await options.beforeAdapterStart())) throw new Error("start checkpoint rejected");
        await options.onAdapterStart(new Date().toISOString());
        const row = sourceRows.find((item) => item.sourceId === sourceId)!;
        row.status = "saved";
        row.resultCount = 0;
        row.attemptCount = options.sourceAttemptCount;
        row.errorCode = null;
        return { fetched: 2, selected: 0, deferred: 0, signature: "sig" };
      },
    );
    mocks.isRefreshCacheInvalidationPending.mockResolvedValue(true);
    mocks.refreshStagedSourceRecency.mockResolvedValue(0);
    mocks.markRefreshSourceInvalidated.mockImplementation(
      async (_jobId: string, _token: string, sourceId: SourceId) => {
        sourceRows.find((row) => row.sourceId === sourceId)!.status = "invalidated";
        return true;
      },
    );
    mocks.markRefreshSourceFailed.mockImplementation(
      async (_jobId: string, _token: string, sourceId: SourceId) => {
        sourceRows.find((row) => row.sourceId === sourceId)!.status = "failed";
        return true;
      },
    );
    mocks.markRefreshSourceUnknown.mockResolvedValue(true);
    mocks.recoverRefreshSource.mockImplementation(
      async (
        _jobId: string,
        _token: string,
        sourceId: SourceId,
        expectedAttemptCount: number,
        maxAttempts: number,
      ) => {
        const row = sourceRows.find((item) => item.sourceId === sourceId)!;
        if (row.attemptCount !== expectedAttemptCount) return { kind: "unchanged" };
        if (
          (row.status === "unknown" || row.status === "executing") &&
          row.attemptCount < maxAttempts
        ) {
          row.status = "pending";
          return { kind: "retry", attemptCount: row.attemptCount };
        }
        if (row.status === "unknown" || row.status === "executing") {
          row.status = "failed";
          row.errorCode = "source-retry-exhausted";
          return { kind: "failed", attemptCount: row.attemptCount };
        }
        return { kind: "unchanged" };
      },
    );
    mocks.markNeedsReconciliation.mockResolvedValue(true);
    mocks.finishRefreshJob.mockResolvedValue(true);
    mocks.gcStaleArticles.mockResolvedValue({ deleted: 0 });
    mocks.listCandidateBatches.mockResolvedValue([]);
    mocks.listRefreshJobCandidates.mockResolvedValue([]);
    mocks.summarizePendingCandidateSignatures.mockResolvedValue([]);
    mocks.freezeNextCandidateBatch.mockResolvedValue(null);
    mocks.retryFailedCandidateBatch.mockResolvedValue(false);
    mocks.sleep.mockResolvedValue(undefined);
  });

  describe("durable step recovery branches", () => {
    const sourceId = SOURCE_IDS[0]!;

    it("rejects registration when the durable owner checkpoint is refused", async () => {
      mocks.bindWorkflowRun.mockResolvedValue(false);

      await expect(registerRunStep("job-id", "execution-token")).rejects.toThrow(
        "Refresh checkpoint rejected: run-owner",
      );
    });

    it("rejects a missing owned job snapshot", async () => {
      mocks.getOwnedRefreshJob.mockResolvedValue(null);

      await expect(getSourceSnapshotStep("job-id")).rejects.toThrow("Refresh job does not exist");
      mocks.getOwnedRefreshJob.mockResolvedValueOnce(null);
      await expect(getFinalSourceSnapshotStep("job-id")).rejects.toThrow(
        "Refresh job does not exist",
      );
    });

    it("rejects a source claim whose durable snapshot is not safely claimable", async () => {
      mocks.claimRefreshSource.mockResolvedValue(null);
      mocks.getRefreshJobSources.mockResolvedValue([
        { ...makeSourceRows()[0], sourceId, status: "unknown", attemptCount: 1 },
      ]);

      await expect(
        collectSourceCandidatesStep("job-id", "execution-token", sourceId),
      ).rejects.toThrow(`Refresh source is not safely claimable: ${sourceId}`);
    });

    it("replays terminal or deferred source outcomes when a repeated claim is declined", async () => {
      mocks.claimRefreshSource.mockResolvedValue(null);
      const source = makeSourceRows()[0]!;

      mocks.getRefreshJobSources.mockResolvedValue([
        { ...source, sourceId, status: "invalidated", resultCount: null, attemptCount: 2 },
      ]);
      await expect(
        collectSourceCandidatesStep("job-id", "execution-token", sourceId),
      ).resolves.toMatchObject({
        status: "saved",
        resultCount: 0,
        attemptCount: 2,
      });

      mocks.getRefreshJobSources.mockResolvedValue([
        { ...source, sourceId, status: "failed", resultCount: null, attemptCount: 4 },
      ]);
      await expect(
        collectSourceCandidatesStep("job-id", "execution-token", sourceId),
      ).resolves.toMatchObject({
        status: "failed",
        attemptCount: 4,
      });

      mocks.getRefreshJobSources.mockResolvedValue([
        {
          ...source,
          sourceId,
          status: "saved",
          resultCount: null,
          attemptCount: 1,
          errorCode: null,
        },
      ]);
      await expect(
        collectSourceCandidatesStep("job-id", "execution-token", sourceId),
      ).resolves.toMatchObject({
        status: "saved",
        resultCount: 0,
        errorCode: undefined,
      });

      mocks.getRefreshJobSources.mockResolvedValue([
        { ...source, sourceId, status: "pending", attemptCount: 0 },
      ]);
      await expect(
        collectSourceCandidatesStep("job-id", "execution-token", sourceId),
      ).resolves.toMatchObject({
        status: "deferred",
        resultCount: 0,
      });
    });

    it("returns no batch when freezing candidates finds nothing eligible", async () => {
      mocks.summarizePendingCandidateSignatures.mockResolvedValue([
        { scoringSignature: "signature", candidateCount: 2, firstOrdinal: 1 },
      ]);
      mocks.freezeNextCandidateBatch.mockResolvedValue(null);

      await expect(
        freezeCandidateBatchStep("job-id", "execution-token", false),
      ).resolves.toBeNull();
    });

    it("uses safe defaults for an empty running batch payload", async () => {
      mocks.getCandidateBatch.mockResolvedValueOnce({
        id: "batch",
        status: "pending",
        attemptCount: 0,
      });
      mocks.claimCandidateBatch.mockResolvedValue({
        id: "batch",
        status: "running",
        attemptCount: 1,
      });
      mocks.getBatchCandidates.mockResolvedValue([]);
      mocks.scoreArticlesById.mockResolvedValue([]);
      mocks.storeCandidateBatchResult.mockResolvedValue(true);
      mocks.getCandidateBatch.mockResolvedValueOnce({
        id: "batch",
        status: "result_ready",
        attemptCount: 1,
        resultJson: "{}",
      });
      mocks.persistIdentifiedCandidateBatch.mockResolvedValue(undefined);
      mocks.markCandidateBatchSaved.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job-id", "execution-token", "batch", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "saved" });
      expect(mocks.scoreArticlesById).toHaveBeenCalledWith(
        [],
        "",
        expect.objectContaining({ rateWaitMode: "throw" }),
      );
    });

    it("normalizes a running candidate with an absent title before batch scoring", async () => {
      mocks.getCandidateBatch.mockResolvedValueOnce({
        id: "batch",
        status: "pending",
        attemptCount: 0,
      });
      mocks.claimCandidateBatch.mockResolvedValue({
        id: "batch",
        status: "running",
        attemptCount: 1,
      });
      mocks.getBatchCandidates.mockResolvedValue([
        { id: "candidate", payloadJson: JSON.stringify({ description: 42 }) },
      ]);
      mocks.scoreArticlesById.mockResolvedValue([{ id: "candidate", score: { summary: "ok" } }]);
      mocks.storeCandidateBatchResult.mockResolvedValue(true);
      mocks.getCandidateBatch.mockResolvedValueOnce({
        id: "batch",
        status: "result_ready",
        attemptCount: 1,
        resultJson: JSON.stringify({ candidate: { summary: "ok" } }),
      });
      mocks.persistIdentifiedCandidateBatch.mockResolvedValue(undefined);
      mocks.markCandidateBatchSaved.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job-id", "execution-token", "batch", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "saved" });
      expect(mocks.scoreArticlesById).toHaveBeenCalledWith(
        [{ id: "candidate", title: "", description: null }],
        "",
        expect.objectContaining({ rateWaitMode: "throw" }),
      );
    });

    it("returns unknown when the result checkpoint lookup is missing after a successful write", async () => {
      mocks.getCandidateBatch
        .mockResolvedValueOnce({ id: "batch", status: "pending", attemptCount: 0 })
        .mockResolvedValueOnce(null);
      mocks.claimCandidateBatch.mockResolvedValue({
        id: "batch",
        status: "running",
        attemptCount: 1,
      });
      mocks.getBatchCandidates.mockResolvedValue([]);
      mocks.scoreArticlesById.mockResolvedValue([]);
      mocks.storeCandidateBatchResult.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job-id", "execution-token", "batch", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "unknown" });
    });

    it("resumes an empty durable result_ready checkpoint safely", async () => {
      mocks.getCandidateBatch.mockResolvedValue({
        id: "batch",
        status: "result_ready",
        attemptCount: 1,
        resultJson: null,
      });
      mocks.persistIdentifiedCandidateBatch.mockResolvedValue(undefined);
      mocks.markCandidateBatchSaved.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job-id", "execution-token", "batch", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "saved" });
      expect(mocks.persistIdentifiedCandidateBatch).toHaveBeenCalledWith(
        "job-id",
        "execution-token",
        "batch",
        [],
      );
    });

    it("rejects an unexpected durable batch state after a lost claim", async () => {
      mocks.getCandidateBatch.mockResolvedValue({
        id: "batch",
        status: "pending",
        attemptCount: 0,
        resultJson: null,
      });
      mocks.claimCandidateBatch.mockResolvedValue(null);
      mocks.getCandidateBatch
        .mockResolvedValueOnce({
          id: "batch",
          status: "pending",
          attemptCount: 0,
          resultJson: null,
        })
        .mockResolvedValueOnce({
          id: "batch",
          status: "failed",
          attemptCount: 0,
          resultJson: null,
        });

      await expect(
        scoreCandidateBatchStep("job-id", "execution-token", "batch", 0, "collection_complete", 0),
      ).rejects.toThrow("Candidate batch is not claimable");
    });

    it("returns false when source cache invalidation is already durable", async () => {
      mocks.isRefreshCacheInvalidationPending.mockResolvedValue(false);
      mocks.getRefreshJobSources.mockResolvedValue([
        { ...makeSourceRows()[0], sourceId, status: "invalidated", attemptCount: 1 },
      ]);

      await expect(
        invalidateSourceCacheStep("job-id", "execution-token", sourceId, 1),
      ).resolves.toBe(false);
    });

    it("rejects cache invalidation when the source snapshot does not confirm success", async () => {
      mocks.isRefreshCacheInvalidationPending.mockResolvedValue(true);
      mocks.markRefreshSourceInvalidated.mockResolvedValue(false);
      mocks.getRefreshJobSources.mockResolvedValue([
        { ...makeSourceRows()[0], sourceId, status: "saved", attemptCount: 1 },
      ]);

      await expect(
        invalidateSourceCacheStep("job-id", "execution-token", sourceId, 1),
      ).rejects.toThrow(`Refresh cache invalidation checkpoint failed: ${sourceId}`);
    });

    it("returns false when invalidation completed before its response was lost", async () => {
      mocks.isRefreshCacheInvalidationPending.mockResolvedValue(true);
      mocks.markRefreshSourceInvalidated.mockResolvedValue(false);
      mocks.getRefreshJobSources.mockResolvedValue([
        { ...makeSourceRows()[0], sourceId, status: "invalidated", attemptCount: 1 },
      ]);

      await expect(
        invalidateSourceCacheStep("job-id", "execution-token", sourceId, 1),
      ).resolves.toBe(false);
    });

    it("rejects an invalidation claim when the source is not durably invalidated", async () => {
      mocks.isRefreshCacheInvalidationPending.mockResolvedValue(false);
      mocks.getRefreshJobSources.mockResolvedValue([]);

      await expect(
        invalidateSourceCacheStep("job-id", "execution-token", sourceId, 1),
      ).rejects.toThrow(`Refresh cache invalidation is not safely claimable: ${sourceId}`);
    });

    it.each([
      ["invalidated", { status: "saved", resultCount: 3, attemptCount: 2 }],
      ["failed", { status: "failed", resultCount: 3, attemptCount: 2 }],
      ["saved", { status: "saved", resultCount: 4, attemptCount: 2, errorCode: "warning" }],
      ["pending", { status: "deferred", resultCount: 0, attemptCount: 2 }],
    ] as const)(
      "returns the durable %s source state when its claim is already held",
      async (status, expected) => {
        mocks.claimRefreshSource.mockResolvedValue(null);
        mocks.getRefreshJobSources.mockResolvedValue([
          {
            ...makeSourceRows()[0],
            sourceId,
            status,
            resultCount: status === "saved" ? 4 : 3,
            attemptCount: 2,
            errorCode: "warning",
          },
        ]);

        await expect(
          collectSourceCandidatesStep("job-id", "execution-token", sourceId),
        ).resolves.toMatchObject(expected);
      },
    );

    it("marks an unknown source outcome when the checkpoint reread also fails", async () => {
      mocks.claimRefreshSource.mockResolvedValue({ attemptCount: 2 });
      mocks.collectRefreshCandidates.mockRejectedValue(new Error("adapter response lost"));
      mocks.getRefreshJobSources.mockRejectedValue(new Error("database unavailable"));
      mocks.markRefreshSourceUnknown.mockResolvedValue(true);

      await expect(
        collectSourceCandidatesStep("job-id", "execution-token", sourceId),
      ).resolves.toEqual({
        status: "unknown",
        resultCount: 0,
        attemptCount: 2,
      });
      expect(mocks.markRefreshSourceUnknown).toHaveBeenCalledWith(
        "job-id",
        "execution-token",
        sourceId,
        "source-outcome-unknown",
        2,
      );
    });

    it("marks the source failed for a classified adapter failure", async () => {
      mocks.claimRefreshSource.mockResolvedValue({ attemptCount: 1 });
      mocks.collectRefreshCandidates.mockRejectedValue(
        new SourceFetchError("timeout", "network", "request timed out"),
      );
      mocks.getRefreshJobSources.mockResolvedValue([]);
      mocks.markRefreshSourceFailed.mockResolvedValue(true);

      await expect(
        collectSourceCandidatesStep("job-id", "execution-token", sourceId),
      ).resolves.toMatchObject({
        status: "failed",
      });
    });

    it("returns the saved checkpoint when adapter failure arrives after durable candidate staging", async () => {
      mocks.claimRefreshSource.mockResolvedValue({ attemptCount: 2 });
      mocks.collectRefreshCandidates.mockRejectedValue(
        new SourceFetchError("timeout", "network", "request timed out"),
      );
      mocks.getRefreshJobSources.mockResolvedValue([
        { ...makeSourceRows()[0], sourceId, status: "saved", resultCount: null, attemptCount: 2 },
      ]);

      await expect(
        collectSourceCandidatesStep("job-id", "execution-token", sourceId),
      ).resolves.toMatchObject({ status: "saved", resultCount: 0, attemptCount: 2 });
      expect(mocks.markRefreshSourceFailed).not.toHaveBeenCalled();
      expect(mocks.markRefreshSourceUnknown).not.toHaveBeenCalled();
    });

    it("marks a scoring batch unknown when its replay claim remains ambiguous", async () => {
      mocks.getCandidateBatch
        .mockResolvedValueOnce({ id: "batch", status: "pending", attemptCount: 0 })
        .mockResolvedValueOnce({ id: "batch", status: "running", attemptCount: 1 });
      mocks.claimCandidateBatch.mockResolvedValue(null);
      mocks.markCandidateBatchUnknown.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job-id", "execution-token", "batch", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "unknown" });
      expect(mocks.markCandidateBatchUnknown).toHaveBeenCalledWith(
        "job-id",
        "execution-token",
        "batch",
        "batch-replay-ambiguous",
        1,
      );
    });

    it("returns unknown for a durable batch state that cannot be scored", async () => {
      mocks.getCandidateBatch.mockResolvedValue({
        id: "batch",
        status: "paused",
        attemptCount: 1,
      });

      await expect(
        scoreCandidateBatchStep("job-id", "execution-token", "batch", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "unknown" });
    });
  });

  it("collects sources with at most two concurrent workers without the obsolete 70-second source gate", async () => {
    const result = await aggregateRefreshWorkflow("job-id", "execution-token");
    expect(result).toEqual({ status: "completed", failedSources: 0 });
    expect(mocks.collectRefreshCandidates.mock.calls.map((call) => call[0]).sort()).toEqual(
      [...SOURCE_IDS].sort(),
    );
    expect(
      mocks.collectRefreshCandidates.mock.calls.every((call) => call[3].strictAdapterErrors),
    ).toBe(true);
    expect(mocks.refreshStagedSourceRecency.mock.calls.map((call) => call[2]).sort()).toEqual(
      [...SOURCE_IDS].sort(),
    );
    expect(mocks.sleep).not.toHaveBeenCalled();
    expect(mocks.revalidateTag).toHaveBeenCalledTimes(SOURCE_IDS.length);
    expect(mocks.finishRefreshJob).toHaveBeenCalledWith("job-id", "execution-token", "completed");
  });

  it("replenishes a freed collection slot while the other source is still running", async () => {
    const gates = new Map<SourceId, { promise: Promise<void>; resolve: () => void }>();
    const startWaiters = new Map<SourceId, () => void>();
    const started = new Set<SourceId>();
    let activeCollections = 0;
    let maximumActiveCollections = 0;
    for (const sourceId of SOURCE_IDS) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      gates.set(sourceId, { promise, resolve });
    }
    mocks.collectRefreshCandidates.mockImplementation(async (sourceId: SourceId) => {
      activeCollections += 1;
      maximumActiveCollections = Math.max(maximumActiveCollections, activeCollections);
      started.add(sourceId);
      startWaiters.get(sourceId)?.();
      try {
        await gates.get(sourceId)!.promise;
        const row = sourceRows.find((item) => item.sourceId === sourceId)!;
        row.status = "saved";
        row.resultCount = 0;
        return { fetched: 0, selected: 0, deferred: 0, signature: "sig" };
      } finally {
        activeCollections -= 1;
      }
    });
    const waitForStart = (sourceId: SourceId) =>
      started.has(sourceId)
        ? Promise.resolve()
        : new Promise<void>((resolve) => startWaiters.set(sourceId, resolve));

    const workflow = aggregateRefreshWorkflow("job-id", "execution-token");
    await Promise.all([waitForStart(SOURCE_IDS[0]!), waitForStart(SOURCE_IDS[1]!)]);
    gates.get(SOURCE_IDS[0]!)!.resolve();
    await waitForStart(SOURCE_IDS[2]!);
    expect(started.has(SOURCE_IDS[1]!)).toBe(true);
    expect(started.has(SOURCE_IDS[2]!)).toBe(true);
    expect(maximumActiveCollections).toBe(2);
    for (const sourceId of SOURCE_IDS) gates.get(sourceId)!.resolve();
    await workflow;
  });

  it("keeps other collection workers moving while one source recovers an unknown outcome", async () => {
    const uncertainSource = SOURCE_IDS[0]!;
    const laterSource = SOURCE_IDS[2]!;
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    const started = new Set<SourceId>();
    let signalRecoveryStarted!: () => void;
    const recoveryStarted = new Promise<void>((resolve) => {
      signalRecoveryStarted = resolve;
    });
    mocks.sleep.mockImplementationOnce(async () => {
      signalRecoveryStarted();
      await recoveryGate;
    });
    mocks.collectRefreshCandidates.mockImplementation(async (sourceId: SourceId) => {
      started.add(sourceId);
      if (sourceId === uncertainSource && !mocks.markRefreshSourceUnknown.mock.calls.length) {
        sourceRows.find((row) => row.sourceId === sourceId)!.status = "unknown";
        throw new Error("ambiguous source outcome");
      } else {
        sourceRows.find((row) => row.sourceId === sourceId)!.status = "saved";
      }
      return { fetched: 1, selected: 1, deferred: 0, signature: "sig" };
    });
    mocks.recoverRefreshSource.mockImplementation(async (...args) => {
      const row = sourceRows.find((item) => item.sourceId === args[2])!;
      row.status = "pending";
      signalRecoveryStarted();
      return {
        kind: "retry" as const,
        attemptCount: args[3],
      };
    });

    const workflow = aggregateRefreshWorkflow("job-id", "execution-token");
    await recoveryStarted;
    await vi.waitFor(() => expect(started.has(laterSource)).toBe(true));
    releaseRecovery();
    await workflow;
    expect(mocks.recoverRefreshSource).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      uncertainSource,
      1,
      2,
    );
  });

  it("replays recency refresh for an already saved source without fetching again", async () => {
    sourceRows[0]!.status = "saved";
    sourceRows[0]!.resultCount = null;

    await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(mocks.collectRefreshCandidates.mock.calls.map((call) => call[0]).sort()).toEqual(
      SOURCE_IDS.slice(1).sort(),
    );
    expect(mocks.refreshStagedSourceRecency.mock.calls.map((call) => call[2]).sort()).toEqual(
      [...SOURCE_IDS].sort(),
    );

    const collectionCount = mocks.collectRefreshCandidates.mock.calls.length;
    for (const source of sourceRows) source.status = "saved";
    await aggregateRefreshWorkflow("job-id", "execution-token");
    expect(mocks.collectRefreshCandidates).toHaveBeenCalledTimes(collectionCount);
  });

  it("marks the refresh failed when every source failed and no batch failed", async () => {
    for (const source of sourceRows) {
      source.status = "failed";
      source.errorCode = "source-unavailable";
      source.resultCount = 0;
    }

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result).toEqual({ status: "failed", failedSources: sourceRows.length });
    expect(mocks.finishRefreshJob).toHaveBeenCalledWith("job-id", "execution-token", "failed");
  });

  it("does not complete when durable recency refresh fails", async () => {
    mocks.refreshStagedSourceRecency.mockRejectedValueOnce(
      new Error("recency database unavailable"),
    );

    await expect(aggregateRefreshWorkflow("job-id", "execution-token")).rejects.toThrow();

    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "workflow-requires-reconciliation",
    );
    expect(mocks.finishRefreshJob).not.toHaveBeenCalled();
  });

  it("reconciles instead of running when the workflow no longer owns the job", async () => {
    mocks.getOwnedRefreshJob.mockResolvedValue({ status: "queued" });

    await expect(aggregateRefreshWorkflow("job-id", "execution-token")).rejects.toThrow(
      "Refresh job is not owned by this workflow",
    );

    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "workflow-requires-reconciliation",
    );
    expect(mocks.collectRefreshCandidates).not.toHaveBeenCalled();
  });

  it("rejects an empty durable source snapshot", async () => {
    mocks.getRefreshJobSources.mockResolvedValue([]);

    await expect(aggregateRefreshWorkflow("job-empty", "execution-token")).rejects.toThrow(
      "Refresh job has no source snapshot",
    );
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-empty",
      "execution-token",
      "workflow-requires-reconciliation",
    );
    expect(mocks.finishRefreshJob).not.toHaveBeenCalled();
  });

  it("reconciles when repeated ambiguous source recovery exhausts its cycle limit", async () => {
    const firstSource = sourceRows[0]!;
    sourceRows = [firstSource];
    firstSource.status = "unknown";
    firstSource.attemptCount = 1;
    mocks.recoverRefreshSource.mockImplementation(
      async (_jobId: string, _token: string, sourceId: SourceId) => {
        const row = sourceRows.find((item) => item.sourceId === sourceId)!;
        row.status = "pending";
        return { kind: "retry", attemptCount: row.attemptCount };
      },
    );
    mocks.markRefreshSourceUnknown.mockImplementation(
      async (_jobId: string, _token: string, sourceId: SourceId) => {
        sourceRows.find((item) => item.sourceId === sourceId)!.status = "unknown";
        return true;
      },
    );
    mocks.collectRefreshCandidates.mockRejectedValue(new Error("adapter response ambiguous"));

    await expect(aggregateRefreshWorkflow("job-cycle-limit", "execution-token")).rejects.toThrow(
      `Refresh source recovery exceeded its bounded cycle: ${SOURCE_IDS[0]}`,
    );
    expect(mocks.recoverRefreshSource).toHaveBeenCalledTimes(3);
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-cycle-limit",
      "execution-token",
      "source-recovery-cycle-limit",
    );
    expect(mocks.finishRefreshJob).not.toHaveBeenCalled();
  });

  it("reconciles a source whose recovery result cannot be claimed", async () => {
    sourceRows[0]!.status = "unknown";
    sourceRows[0]!.attemptCount = 1;
    mocks.recoverRefreshSource.mockResolvedValueOnce({ kind: "unchanged", attemptCount: 1 });

    await expect(aggregateRefreshWorkflow("job-id", "execution-token")).rejects.toThrow(
      `Refresh source recovery is not claimable: ${SOURCE_IDS[0]}`,
    );

    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "workflow-requires-reconciliation",
    );
  });

  it("reconciles an unknown batch whose outcome remains unresolved", async () => {
    mocks.listCandidateBatches.mockResolvedValue([{ id: "unknown-batch", status: "unknown" }]);
    mocks.summarizePendingCandidateSignatures.mockResolvedValue([]);
    mocks.getCandidateBatch.mockResolvedValue({
      id: "unknown-batch",
      status: "unknown",
      resultJson: null,
    });
    mocks.recoverUnknownCandidateBatch.mockResolvedValue("unchanged");

    await expect(aggregateRefreshWorkflow("job-id", "execution-token")).rejects.toThrow(
      "Candidate batch could not be recovered safely",
    );

    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "candidate-batch-outcome-unresolved",
    );
    expect(mocks.finishRefreshJob).not.toHaveBeenCalled();
  });

  it.each([
    ["saved", { status: "saved", resultJson: null }, "completed"],
    [
      "result_ready",
      {
        status: "result_ready",
        resultJson: JSON.stringify({
          c1: { summary: "summary", usefulness: 2, ntt_relevance: 3, reason: "reason" },
        }),
      },
      "completed",
    ],
    ["failed", { status: "failed", resultJson: null }, "partial"],
  ] as const)(
    "finishes unknown-batch recovery when the durable outcome is %s",
    async (_label, recoveredSnapshot, expectedStatus) => {
      mocks.listCandidateBatches.mockResolvedValue([{ id: "unknown-batch", status: "unknown" }]);
      mocks.summarizePendingCandidateSignatures.mockResolvedValue([]);
      mocks.recoverUnknownCandidateBatch.mockResolvedValue("not-claimable");
      mocks.getCandidateBatch
        .mockResolvedValueOnce({ id: "unknown-batch", status: "unknown", resultJson: null })
        .mockResolvedValueOnce({ id: "unknown-batch", ...recoveredSnapshot });
      if (recoveredSnapshot.status === "result_ready") {
        mocks.getCandidateBatch.mockResolvedValueOnce({
          id: "unknown-batch",
          ...recoveredSnapshot,
        });
        mocks.persistIdentifiedCandidateBatch.mockResolvedValue(1);
        mocks.markCandidateBatchSaved.mockResolvedValue(true);
      }

      const result = await aggregateRefreshWorkflow("job-unknown-terminal", "execution-token");

      expect(result.status).toBe(expectedStatus);
      expect(mocks.markNeedsReconciliation).not.toHaveBeenCalledWith(
        "job-unknown-terminal",
        "execution-token",
        "candidate-batch-outcome-unresolved",
      );
    },
  );

  it.each([
    ["result_ready", "completed"],
    ["unknown", "partial"],
  ] as const)(
    "recovers batch state %s after the bounded workflow cycle limit",
    async (terminalStatus, expectedStatus) => {
      let reads = 0;
      mocks.listCandidateBatches.mockResolvedValue([{ id: "cycle-batch", status: "failed" }]);
      mocks.summarizePendingCandidateSignatures.mockResolvedValue([]);
      mocks.retryFailedCandidateBatch.mockResolvedValue(true);
      mocks.getCandidateBatch.mockImplementation(async () => {
        reads++;
        if (reads <= 8) {
          return { id: "cycle-batch", status: "failed", attemptCount: 1, resultJson: null };
        }
        return {
          id: "cycle-batch",
          status: terminalStatus,
          attemptCount: 1,
          resultJson:
            terminalStatus === "result_ready"
              ? JSON.stringify({
                  c1: { summary: "summary", usefulness: 2, ntt_relevance: 3, reason: "reason" },
                })
              : null,
        };
      });
      if (terminalStatus === "result_ready") {
        mocks.persistIdentifiedCandidateBatch.mockResolvedValue(1);
        mocks.markCandidateBatchSaved.mockResolvedValue(true);
      } else {
        mocks.recoverUnknownCandidateBatch.mockResolvedValue("failed");
      }

      const result = await aggregateRefreshWorkflow("job-cycle-batch", "execution-token");

      expect(result.status).toBe(expectedStatus);
      expect(mocks.retryFailedCandidateBatch).toHaveBeenCalledTimes(8);
    },
  );

  it("reconciles when final result_ready scoring is not saved within the cycle limit", async () => {
    let reads = 0;
    mocks.listCandidateBatches.mockResolvedValue([{ id: "cycle-batch", status: "failed" }]);
    mocks.summarizePendingCandidateSignatures.mockResolvedValue([]);
    mocks.retryFailedCandidateBatch.mockResolvedValue(true);
    mocks.getCandidateBatch.mockImplementation(async () => {
      reads++;
      if (reads <= 8) return { id: "cycle-batch", status: "failed", attemptCount: 1 };
      if (reads === 9)
        return { id: "cycle-batch", status: "result_ready", attemptCount: 1, resultJson: "{}" };
      return { id: "cycle-batch", status: "unknown", attemptCount: 1 };
    });

    await expect(aggregateRefreshWorkflow("job-cycle-batch", "execution-token")).rejects.toThrow(
      "Candidate batch exceeded its bounded workflow cycle",
    );
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-cycle-batch",
      "execution-token",
      "candidate-batch-workflow-cycle-limit",
    );
  });

  it("reconciles when a batch remains in an unhandled state after the cycle limit", async () => {
    let reads = 0;
    mocks.listCandidateBatches.mockResolvedValue([{ id: "cycle-batch", status: "failed" }]);
    mocks.summarizePendingCandidateSignatures.mockResolvedValue([]);
    mocks.retryFailedCandidateBatch.mockResolvedValue(true);
    mocks.getCandidateBatch.mockImplementation(async () => {
      reads++;
      return {
        id: "cycle-batch",
        status: reads <= 8 ? "failed" : "saved",
        attemptCount: 1,
        resultJson: null,
      };
    });

    await expect(
      aggregateRefreshWorkflow("job-cycle-batch-unhandled", "execution-token"),
    ).rejects.toThrow("Candidate batch exceeded its bounded workflow cycle");
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-cycle-batch-unhandled",
      "execution-token",
      "candidate-batch-workflow-cycle-limit",
    );
  });

  it("reconciles when unknown batch recovery requests a retry beyond the cycle limit", async () => {
    let reads = 0;
    mocks.listCandidateBatches.mockResolvedValue([{ id: "cycle-batch", status: "failed" }]);
    mocks.summarizePendingCandidateSignatures.mockResolvedValue([]);
    mocks.retryFailedCandidateBatch.mockResolvedValue(true);
    mocks.getCandidateBatch.mockImplementation(async () => {
      reads++;
      return reads <= 8
        ? { id: "cycle-batch", status: "failed", attemptCount: 1 }
        : { id: "cycle-batch", status: "unknown", attemptCount: 2 };
    });
    mocks.recoverUnknownCandidateBatch.mockResolvedValue("retry");

    await expect(aggregateRefreshWorkflow("job-cycle-batch", "execution-token")).rejects.toThrow(
      "Candidate batch exceeded its bounded workflow cycle",
    );
    expect(mocks.recoverUnknownCandidateBatch).toHaveBeenCalledWith(
      "job-cycle-batch",
      "execution-token",
      "cycle-batch",
      2,
    );
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-cycle-batch",
      "execution-token",
      "candidate-batch-workflow-cycle-limit",
    );
  });

  it("emits a failed collection timing metric when recovery aborts the source loop", async () => {
    sourceRows[0]!.status = "unknown";
    sourceRows[0]!.attemptCount = 1;
    mocks.recoverRefreshSource.mockRejectedValueOnce(new Error("recovery store unavailable"));
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    await expect(
      aggregateRefreshWorkflow("job-metric-failed", "execution-token"),
    ).rejects.toThrow();

    const metric = info.mock.calls
      .filter(([prefix]) => prefix === "[aggregate-collection-workflow-metric]")
      .map(([, event]) => JSON.parse(String(event)) as Record<string, unknown>)[0];
    expect(metric).toMatchObject({
      sourceCount: SOURCE_IDS.length,
      outcome: "failed",
      recoveryWaitRequestedMs: 0,
    });
    expect(metric?.collectionElapsedMs).toEqual(expect.any(Number));
  });

  it("stops waiting when a source claim stays deferred beyond the bounded wait", async () => {
    mocks.claimRefreshSource.mockResolvedValue(null);

    await expect(aggregateRefreshWorkflow("job-deferred", "execution-token")).rejects.toThrow(
      "Refresh source claim remained pending",
    );
    expect(mocks.claimRefreshSource.mock.calls.length).toBeGreaterThanOrEqual(121);
    expect(mocks.claimRefreshSource.mock.calls.length).toBeLessThan(300);
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-deferred",
      "execution-token",
      "workflow-requires-reconciliation",
    );
  });

  it("sanitizes unexpected workflow errors before reconciliation", async () => {
    const failure = new Error("sensitive database detail");
    Object.defineProperty(failure, "code", { value: "not safe!" });
    mocks.getOwnedRefreshJob.mockRejectedValue(failure);

    await expect(aggregateRefreshWorkflow("job-error", "execution-token")).rejects.toThrow(
      "Refresh workflow requires reconciliation (Error)",
    );
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-error",
      "execution-token",
      "workflow-requires-reconciliation",
    );
  });

  it("sanitizes non-Error workflow rejections before reconciliation", async () => {
    mocks.getOwnedRefreshJob.mockRejectedValue("raw failure details");

    await expect(aggregateRefreshWorkflow("job-non-error", "execution-token")).rejects.toThrow(
      "Refresh workflow requires reconciliation (unknown)",
    );
  });

  it("skips sources that are already terminal in the durable snapshot", async () => {
    for (const [index, row] of sourceRows.entries()) {
      row.status = index === 0 ? "invalidated" : "failed";
      row.resultCount = 0;
    }

    await expect(
      aggregateRefreshWorkflow("job-terminal-sources", "execution-token"),
    ).resolves.toEqual({
      status: "partial",
      failedSources: SOURCE_IDS.length - 1,
    });
    expect(mocks.collectRefreshCandidates).not.toHaveBeenCalled();
  });

  it("stops full and tail batch freezing when no immutable batch is created", async () => {
    mocks.listCandidateBatches.mockResolvedValue([]);
    mocks.freezeNextCandidateBatch.mockResolvedValue(null);
    let summaryReads = 0;
    mocks.summarizePendingCandidateSignatures.mockImplementation(async () => {
      summaryReads++;
      return summaryReads < 4
        ? [{ scoringSignature: "sig", candidateCount: 50, firstOrdinal: 0 }]
        : [];
    });

    await expect(aggregateRefreshWorkflow("job-empty-freeze", "execution-token")).resolves.toEqual({
      status: "completed",
      failedSources: 0,
    });
    expect(mocks.freezeNextCandidateBatch).toHaveBeenCalledTimes(2);
  });

  it("reconciles when a pending candidate remains after the bounded batch flush", async () => {
    mocks.listCandidateBatches.mockResolvedValue([]);
    mocks.freezeNextCandidateBatch.mockResolvedValue(null);
    let summaryReads = 0;
    mocks.summarizePendingCandidateSignatures.mockImplementation(async () => {
      summaryReads++;
      if (summaryReads <= 2) {
        return [{ scoringSignature: "sig", candidateCount: 50, firstOrdinal: 0 }];
      }
      return [{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 50 }];
    });

    await expect(
      aggregateRefreshWorkflow("job-pending-candidates", "execution-token"),
    ).rejects.toThrow("Candidate batches remain pending after bounded flush");
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-pending-candidates",
      "execution-token",
      "candidate-batches-remain-pending",
    );
  });

  it("collects a failed source as partial and continues to the remaining sources", async () => {
    const failedSource = SOURCE_IDS[0];
    mocks.collectRefreshCandidates.mockImplementation(async (sourceId: SourceId) => {
      if (sourceId === failedSource) throw new SourceFetchError(sourceId, "http", "HTTP 503");
      return { fetched: 1, selected: 0, deferred: 0, signature: "sig" };
    });
    const result = await aggregateRefreshWorkflow("job-id", "execution-token");
    expect(result).toEqual({ status: "partial", failedSources: 1 });
    expect(mocks.markRefreshSourceFailed).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      failedSource,
      "source-http",
      1,
    );
    expect(mocks.collectRefreshCandidates).toHaveBeenCalledTimes(SOURCE_IDS.length);
  });

  it("rereads the atomic source checkpoint after an ambiguous staging response", async () => {
    const sourceId = SOURCE_IDS[0]!;
    mocks.collectRefreshCandidates.mockImplementationOnce(async () => {
      const row = sourceRows.find((item) => item.sourceId === sourceId)!;
      row.status = "saved";
      row.resultCount = 4;
      throw new Error("database response lost after commit");
    });

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result).toEqual({ status: "completed", failedSources: 0 });
    expect(mocks.collectRefreshCandidates).toHaveBeenCalledTimes(SOURCE_IDS.length);
    expect(mocks.markRefreshSourceUnknown).not.toHaveBeenCalled();
    expect(mocks.markNeedsReconciliation).not.toHaveBeenCalled();
  });

  it("automatically retries an uncertain source once and completes without reconciliation", async () => {
    const sourceId = SOURCE_IDS[0]!;
    let calls = 0;
    mocks.collectRefreshCandidates.mockImplementation(
      async (
        id: SourceId,
        _jobId: string,
        _token: string,
        options: {
          beforeAdapterStart: () => Promise<boolean>;
          onAdapterStart: (startedAt: string) => Promise<boolean>;
          sourceAttemptCount: number;
        },
      ) => {
        calls += 1;
        const row = sourceRows.find((item) => item.sourceId === id)!;
        if (id === sourceId && calls === 1) {
          row.status = "unknown";
          row.errorCode = "source-outcome-unknown";
          throw new Error("source response outcome lost");
        }
        row.status = "saved";
        row.resultCount = 1;
        row.attemptCount = options.sourceAttemptCount;
        row.errorCode = null;
        return { fetched: 1, selected: 0, deferred: 0, signature: "sig" };
      },
    );

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result).toEqual({ status: "completed", failedSources: 0 });
    expect(
      mocks.collectRefreshCandidates.mock.calls.filter((call) => call[0] === sourceId),
    ).toHaveLength(2);
    expect(mocks.recoverRefreshSource).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      sourceId,
      1,
      2,
    );
    expect(mocks.sleep).toHaveBeenCalledWith(1_000);
    expect(mocks.markNeedsReconciliation).not.toHaveBeenCalled();
  });

  it("stops uncertain-source recovery after the persistent attempt limit", async () => {
    const sourceId = SOURCE_IDS[0]!;
    sourceRows[0]!.status = "unknown";
    sourceRows[0]!.attemptCount = 2;

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result).toEqual({ status: "partial", failedSources: 1 });
    expect(mocks.collectRefreshCandidates.mock.calls.some((call) => call[0] === sourceId)).toBe(
      false,
    );
    expect(sourceRows[0]!.status).toBe("failed");
    expect(mocks.markNeedsReconciliation).not.toHaveBeenCalled();
  });

  it("freezes full batches first and flushes the final tail", async () => {
    const fullBatch = { id: "full", status: "pending" };
    const tailBatch = { id: "tail", status: "pending" };
    mocks.summarizePendingCandidateSignatures
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 51, firstOrdinal: 0 }])
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 51, firstOrdinal: 0 }])
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 50 }])
      .mockResolvedValueOnce([]);
    mocks.freezeNextCandidateBatch
      .mockResolvedValueOnce(fullBatch)
      .mockResolvedValueOnce(tailBatch)
      .mockResolvedValueOnce(null);
    mocks.listCandidateBatches.mockResolvedValue([]);
    mocks.getCandidateBatch.mockImplementation(
      async (_jobId: string, _token: string, id: string) => ({
        id,
        status: "saved",
        resultJson: null,
        errorCode: null,
      }),
    );

    await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(mocks.freezeNextCandidateBatch.mock.calls.map((call) => call[3])).toEqual([false, true]);
  });

  it.each([false, true])(
    "emits a replay-deduplicable SDK-boundary metric without article content (logger throws: %s)",
    async (loggerThrows) => {
      mocks.summarizePendingCandidateSignatures
        .mockResolvedValueOnce([
          { scoringSignature: "sig-a", candidateCount: 1, firstOrdinal: 0 },
          { scoringSignature: "sig-b", candidateCount: 1, firstOrdinal: 1 },
        ])
        .mockResolvedValueOnce([
          { scoringSignature: "sig-a", candidateCount: 1, firstOrdinal: 0 },
          { scoringSignature: "sig-b", candidateCount: 1, firstOrdinal: 1 },
        ])
        .mockResolvedValueOnce([{ scoringSignature: "sig-b", candidateCount: 1, firstOrdinal: 1 }])
        .mockResolvedValueOnce([]);
      mocks.freezeNextCandidateBatch
        .mockResolvedValueOnce({ id: "batch-failed", status: "pending" })
        .mockResolvedValueOnce({ id: "batch-metric", status: "pending" })
        .mockResolvedValue(null);
      mocks.listCandidateBatches.mockResolvedValue([]);
      const candidateBatchReads = new Map<string, number>();
      const terminalFailedBatchIds = new Set<string>();
      mocks.getCandidateBatch.mockImplementation(
        async (_jobId: string, _token: string, id: string) => {
          const reads = (candidateBatchReads.get(id) ?? 0) + 1;
          candidateBatchReads.set(id, reads);
          if (reads === 1 || (id === "batch-failed" && !terminalFailedBatchIds.has(id))) {
            return {
              id,
              status: "pending",
              attemptCount: 0,
              resultJson: null,
              errorCode: null,
            };
          }
          if (id === "batch-failed") {
            return {
              id,
              status: "failed",
              attemptCount: 1,
              resultJson: null,
              errorCode: "candidate-batch-scoring-failed",
            };
          }
          return {
            id,
            status: "result_ready",
            attemptCount: 1,
            resultJson: JSON.stringify({
              c2: { summary: "safe summary", usefulness: 2, ntt_relevance: 3, reason: "safe" },
            }),
            errorCode: null,
          };
        },
      );
      mocks.claimCandidateBatch.mockImplementation(
        async (_jobId: string, _token: string, id: string) => ({
          id,
          status: "running",
          attemptCount: 1,
        }),
      );
      mocks.getBatchCandidates.mockImplementation(
        async (_jobId: string, _token: string, id: string) => [
          {
            id: id === "batch-failed" ? "c1" : "c2",
            payloadJson: JSON.stringify({
              title: "private article title",
              description: "private article description",
              preferenceSection: "private preference",
            }),
          },
        ],
      );
      mocks.scoreArticlesById
        .mockRejectedValueOnce(new Error("expected batch failure"))
        .mockImplementation(async (_articles, _preference, options) => {
          options.onHttpAttempt();
          options.onHttpAttempt();
          return [
            {
              id: "c2",
              score: {
                summary: "safe summary",
                usefulness: 2,
                ntt_relevance: 3,
                reason: "safe",
              },
            },
          ];
        });
      mocks.markCandidateBatchFailed.mockImplementation(
        async (_jobId: string, _token: string, id: string) => {
          terminalFailedBatchIds.add(id);
          return true;
        },
      );
      mocks.storeCandidateBatchResult.mockResolvedValue(true);
      mocks.persistIdentifiedCandidateBatch.mockResolvedValue(1);
      mocks.markCandidateBatchSaved.mockResolvedValue(true);
      const info = vi.spyOn(console, "info").mockImplementation(() => {
        if (loggerThrows) throw new Error("logger unavailable");
      });

      const result = await aggregateRefreshWorkflow("job-metric", "execution-token");

      expect(result.status).toBe("partial");
      expect(mocks.persistIdentifiedCandidateBatch).toHaveBeenCalledTimes(1);
      if (!loggerThrows) {
        const metrics = info.mock.calls
          .filter(([prefix]) => prefix === "[aggregate-presend-metric]")
          .map(([, event]) => JSON.parse(String(event)) as Record<string, unknown>);
        expect(metrics).toHaveLength(2);
        expect(metrics.map((event) => event.eventId)).toEqual([
          "job-metric:batch-metric:1:0:1:sdk-call",
          "job-metric:batch-metric:1:0:2:sdk-call",
        ]);
        expect(metrics[0]).toMatchObject({
          boundary: "batch_interval_elapsed",
          internalRetryIndex: 1,
          measurement: "sdk_call_before_generateContent_not_http_start",
          elapsedIncludes: "shared_slot_claim_and_attempt_checkpoint",
        });
        expect(metrics[0].boundaryClockRelation).toMatch(
          /observed_before_boundary|observed_after_or_equal_boundary/,
        );
        const serializedMetrics = JSON.stringify(metrics);
        expect(serializedMetrics).not.toContain("private article");
        expect(serializedMetrics).not.toContain("private preference");
      }
    },
  );

  it("durably sleeps and retries the same batch when the shared Gemini slot is busy", async () => {
    const batch = {
      id: "batch-1",
      status: "pending",
      attemptCount: 0,
      resultJson: null,
      errorCode: null,
    };
    mocks.summarizePendingCandidateSignatures
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([]);
    mocks.freezeNextCandidateBatch.mockResolvedValueOnce(batch).mockResolvedValue(null);
    mocks.getCandidateBatch.mockImplementation(async () => ({ ...batch }));
    mocks.claimCandidateBatch.mockResolvedValue({ ...batch, status: "running", attemptCount: 1 });
    mocks.getBatchCandidates.mockResolvedValue([
      {
        id: "c1",
        payloadJson: JSON.stringify({
          title: "title",
          description: "description",
          preferenceSection: "",
        }),
      },
    ]);
    mocks.scoreArticlesById
      .mockRejectedValueOnce(new GeminiSlotWaitError(true, 1_500))
      .mockResolvedValueOnce([
        { id: "c1", score: { summary: "s", usefulness: 2, ntt_relevance: 3, reason: "r" } },
      ]);
    mocks.deferCandidateBatchForRateLimit.mockResolvedValue(true);
    mocks.storeCandidateBatchResult.mockResolvedValue(true);
    mocks.persistIdentifiedCandidateBatch.mockResolvedValue(1);
    mocks.markCandidateBatchSaved.mockResolvedValue(true);
    mocks.getCandidateBatch.mockImplementation(
      async (_jobId: string, _token: string, _id: string) => ({
        ...batch,
        status: mocks.storeCandidateBatchResult.mock.calls.length ? "result_ready" : "pending",
        resultJson: JSON.stringify({
          c1: { summary: "s", usefulness: 2, ntt_relevance: 3, reason: "r" },
        }),
      }),
    );
    mocks.sleep.mockResolvedValue(undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result.status).toBe("completed");
    expect(mocks.deferCandidateBatchForRateLimit).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "batch-1",
      false,
    );
    expect(mocks.sleep).toHaveBeenCalledWith(1_500);
    expect(mocks.scoreArticlesById).toHaveBeenCalledTimes(2);
    const waitMetric = info.mock.calls
      .filter(([prefix]) => prefix === "[aggregate-presend-metric]")
      .map(([, event]) => JSON.parse(String(event)) as Record<string, unknown>)
      .find((event) => event.event === "shared_slot_wait");
    expect(waitMetric).toMatchObject({
      jobId: "job-id",
      batchId: "batch-1",
      boundary: "collection_complete",
      requestedWaitMs: 1_500,
      attemptsSent: 0,
    });
  });

  it("fails the batch after a bounded number of durable rate-limit waits", async () => {
    const batch = {
      id: "stuck-slot",
      status: "pending",
      attemptCount: 0,
      resultJson: null,
      errorCode: null,
    };
    mocks.summarizePendingCandidateSignatures
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([]);
    mocks.freezeNextCandidateBatch.mockResolvedValueOnce(batch).mockResolvedValue(null);
    mocks.listCandidateBatches.mockResolvedValue([]);
    mocks.getCandidateBatch.mockResolvedValue({ ...batch });
    mocks.claimCandidateBatch.mockResolvedValue({ ...batch, status: "running", attemptCount: 1 });
    mocks.getBatchCandidates.mockResolvedValue([
      {
        id: "c1",
        payloadJson: JSON.stringify({
          title: "title",
          description: "description",
          preferenceSection: "",
        }),
      },
    ]);
    mocks.scoreArticlesById.mockRejectedValue(new GeminiSlotWaitError(true, 1_500));
    mocks.deferCandidateBatchForRateLimit.mockResolvedValue(true);
    mocks.markCandidateBatchFailed.mockResolvedValue(true);

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result).toEqual({ status: "partial", failedSources: 1 });
    expect(mocks.sleep).toHaveBeenCalledTimes(2);
    expect(mocks.scoreArticlesById).toHaveBeenCalledTimes(3);
    expect(mocks.markCandidateBatchFailed).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "stuck-slot",
      "gemini-rate-limit-wait-exhausted",
    );
    expect(mocks.finishRefreshJob).toHaveBeenCalledWith("job-id", "execution-token", "partial");
  });

  it("reconciles when the rate-limit exhaustion checkpoint is refused", async () => {
    const batch = {
      id: "uncheckpointed-slot",
      status: "pending",
      attemptCount: 0,
      resultJson: null,
      errorCode: null,
    };
    mocks.summarizePendingCandidateSignatures
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([]);
    mocks.freezeNextCandidateBatch.mockResolvedValueOnce(batch).mockResolvedValue(null);
    mocks.getCandidateBatch.mockResolvedValue({ ...batch });
    mocks.claimCandidateBatch.mockResolvedValue({ ...batch, status: "running", attemptCount: 1 });
    mocks.getBatchCandidates.mockResolvedValue([
      {
        id: "c1",
        payloadJson: JSON.stringify({ title: "title", description: "description" }),
      },
    ]);
    mocks.scoreArticlesById.mockRejectedValue(new GeminiSlotWaitError(true, 1_500));
    mocks.deferCandidateBatchForRateLimit.mockResolvedValue(true);
    mocks.markCandidateBatchFailed.mockResolvedValue(false);

    await expect(
      aggregateRefreshWorkflow("job-uncheckpointed-slot", "execution-token"),
    ).rejects.toThrow("Refresh checkpoint rejected: candidate-batch-rate-wait-exhausted");
    expect(mocks.markNeedsReconciliation).toHaveBeenCalledWith(
      "job-uncheckpointed-slot",
      "execution-token",
      "workflow-requires-reconciliation",
    );
  });

  it("fails immediately when a busy slot has no automatic recovery deadline", async () => {
    const batch = {
      id: "unknown-owner",
      status: "pending",
      attemptCount: 0,
      resultJson: null,
      errorCode: null,
    };
    mocks.summarizePendingCandidateSignatures
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([]);
    mocks.freezeNextCandidateBatch.mockResolvedValueOnce(batch).mockResolvedValue(null);
    mocks.listCandidateBatches.mockResolvedValue([]);
    mocks.getCandidateBatch.mockResolvedValue({ ...batch });
    mocks.claimCandidateBatch.mockResolvedValue({ ...batch, status: "running", attemptCount: 1 });
    mocks.getBatchCandidates.mockResolvedValue([
      {
        id: "c1",
        payloadJson: JSON.stringify({
          title: "title",
          description: "description",
          preferenceSection: "",
        }),
      },
    ]);
    mocks.scoreArticlesById.mockRejectedValue(new GeminiSlotWaitError(false));
    mocks.markCandidateBatchFailed.mockResolvedValue(true);

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result).toEqual({ status: "partial", failedSources: 1 });
    expect(mocks.sleep).not.toHaveBeenCalled();
    expect(mocks.deferCandidateBatchForRateLimit).not.toHaveBeenCalled();
    expect(mocks.markCandidateBatchFailed).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "unknown-owner",
      "gemini-owner-unrecoverable",
      1,
    );
  });

  it("automatically marks an ambiguous replay failed after the bounded retry budget", async () => {
    mocks.listCandidateBatches.mockResolvedValue([{ id: "uncertain", status: "running" }]);
    let status = "running";
    mocks.getCandidateBatch.mockImplementation(async () => ({
      id: "uncertain",
      status,
      resultJson: null,
      attemptCount: 2,
    }));
    mocks.markCandidateBatchUnknown.mockResolvedValue(true);
    mocks.recoverUnknownCandidateBatch.mockImplementation(async () => {
      status = "failed";
      return "failed";
    });
    const result = await aggregateRefreshWorkflow("job-id", "execution-token");
    expect(result).toEqual({ status: "partial", failedSources: 1 });
    expect(mocks.markCandidateBatchUnknown).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "uncertain",
      "batch-replay-ambiguous",
      2,
    );
    expect(mocks.recoverUnknownCandidateBatch).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "uncertain",
      2,
    );
    expect(mocks.scoreArticlesById).not.toHaveBeenCalled();
    expect(mocks.finishRefreshJob).toHaveBeenCalledWith("job-id", "execution-token", "partial");
  });

  it("automatically retries one ambiguous batch result and persists the recovered result", async () => {
    let status = "unknown";
    let attemptCount = 1;
    const storedResult = {
      c1: { summary: "summary", usefulness: 3, ntt_relevance: 2, reason: "reason" },
    };
    mocks.listCandidateBatches.mockResolvedValue([{ id: "uncertain", status: "unknown" }]);
    mocks.getCandidateBatch.mockImplementation(async () => ({
      id: "uncertain",
      status,
      attemptCount,
      resultJson: status === "result_ready" ? JSON.stringify(storedResult) : null,
      errorCode: null,
    }));
    mocks.recoverUnknownCandidateBatch.mockImplementation(async () => {
      status = "pending";
      return "retry";
    });
    mocks.claimCandidateBatch.mockImplementation(async () => {
      status = "running";
      attemptCount = 2;
      return { id: "uncertain", status, attemptCount };
    });
    mocks.getBatchCandidates.mockResolvedValue([
      {
        id: "c1",
        payloadJson: JSON.stringify({
          title: "title",
          description: "description",
          preferenceSection: "",
        }),
      },
    ]);
    mocks.scoreArticlesById.mockResolvedValue([{ id: "c1", score: storedResult.c1 }]);
    mocks.storeCandidateBatchResult.mockImplementation(async () => {
      status = "result_ready";
      return true;
    });
    mocks.persistIdentifiedCandidateBatch.mockResolvedValue(1);
    mocks.markCandidateBatchSaved.mockImplementation(async () => {
      status = "saved";
      return true;
    });

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result).toEqual({ status: "completed", failedSources: 0 });
    expect(mocks.recoverUnknownCandidateBatch).toHaveBeenCalledTimes(1);
    expect(mocks.sleep).toHaveBeenCalledWith(1_000);
    expect(mocks.scoreArticlesById).toHaveBeenCalledTimes(1);
    expect(mocks.finishRefreshJob).toHaveBeenCalledWith("job-id", "execution-token", "completed");
  });

  it("marks the job partial when candidate batches fail instead of finishing cleanly", async () => {
    mocks.listCandidateBatches.mockResolvedValue([{ id: "failed", status: "failed" }]);
    mocks.getCandidateBatch.mockResolvedValue({
      id: "failed",
      status: "failed",
      resultJson: null,
      errorCode: "scoring-failed",
    });
    mocks.retryFailedCandidateBatch.mockResolvedValue(false);

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result).toEqual({ status: "partial", failedSources: 1 });
    expect(mocks.finishRefreshJob).toHaveBeenCalledWith("job-id", "execution-token", "partial");
  });

  it("replays a persisted batch result without another Gemini request", async () => {
    let batchStatus = "result_ready";
    const storedResult = JSON.stringify({
      c1: { summary: "summary", usefulness: 2, ntt_relevance: 3, reason: "reason" },
    });
    mocks.listCandidateBatches.mockImplementation(async () => [
      { id: "ready", status: batchStatus },
    ]);
    mocks.getCandidateBatch.mockImplementation(async () => ({
      id: "ready",
      status: batchStatus,
      resultJson: storedResult,
      errorCode: null,
    }));
    mocks.getBatchCandidates.mockResolvedValue([
      {
        id: "c1",
        payloadJson: JSON.stringify({
          title: "title",
          description: "description",
          url: "https://example.com/article",
          publishedAt: "2026-01-01T00:00:00.000Z",
          sourceName: "Example",
        }),
        contentHash: "hash",
        scoringSignature: "signature",
        representativeSourceId: SOURCE_IDS[0],
      },
    ]);
    mocks.persistIdentifiedCandidateBatch.mockResolvedValue(1);
    mocks.markCandidateBatchSaved.mockImplementation(async () => {
      batchStatus = "saved";
      return true;
    });

    const result = await aggregateRefreshWorkflow("job-id", "execution-token");

    expect(result.status).toBe("completed");
    expect(mocks.scoreArticlesById).not.toHaveBeenCalled();
    expect(mocks.persistIdentifiedCandidateBatch).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "ready",
      [
        {
          id: "c1",
          score: { summary: "summary", usefulness: 2, ntt_relevance: 3, reason: "reason" },
        },
      ],
    );
    expect(mocks.persistIdentifiedCandidateBatch.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.gcStaleArticles.mock.invocationCallOrder[0]!,
    );
  });

  it("does not finish the job when saving a model result has an ambiguous outcome", async () => {
    mocks.summarizePendingCandidateSignatures
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([{ scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 }])
      .mockResolvedValueOnce([]);
    mocks.freezeNextCandidateBatch
      .mockResolvedValueOnce({ id: "ambiguous", status: "pending" })
      .mockResolvedValue(null);
    mocks.listCandidateBatches.mockResolvedValue([]);
    mocks.getCandidateBatch.mockResolvedValue({
      id: "ambiguous",
      status: "pending",
      resultJson: null,
    });
    mocks.claimCandidateBatch.mockResolvedValue({
      id: "ambiguous",
      status: "running",
      attemptCount: 1,
    });
    mocks.getBatchCandidates.mockResolvedValue([
      {
        id: "c1",
        payloadJson: JSON.stringify({
          title: "title",
          description: "description",
          preferenceSection: "",
        }),
      },
    ]);
    mocks.scoreArticlesById.mockResolvedValue([
      { id: "c1", score: { summary: "s", usefulness: 2, ntt_relevance: 3, reason: "r" } },
    ]);
    mocks.storeCandidateBatchResult.mockRejectedValue(new Error("database response lost"));
    mocks.getCandidateBatch
      .mockResolvedValueOnce({ id: "ambiguous", status: "pending", resultJson: null })
      .mockResolvedValueOnce({ id: "ambiguous", status: "running", resultJson: null });
    mocks.markCandidateBatchUnknown.mockResolvedValue(true);

    mocks.recoverUnknownCandidateBatch.mockResolvedValue("failed");
    const result = await aggregateRefreshWorkflow("job-id", "execution-token");
    expect(result).toEqual({ status: "partial", failedSources: 1 });
    expect(mocks.markCandidateBatchUnknown).toHaveBeenCalledWith(
      "job-id",
      "execution-token",
      "ambiguous",
      "candidate-result-checkpoint-unknown",
      1,
    );
    expect(mocks.finishRefreshJob).toHaveBeenCalledWith("job-id", "execution-token", "partial");
  });

  describe("durable batch step replay", () => {
    it("returns already durable terminal batch outcomes without rescoring", async () => {
      mocks.getCandidateBatch
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "saved", status: "saved" })
        .mockResolvedValueOnce({ id: "unknown", status: "unknown" })
        .mockResolvedValueOnce({ id: "failed", status: "failed", errorCode: null });

      await expect(
        scoreCandidateBatchStep("job", "token", "missing", 0, "collection_complete", 0),
      ).rejects.toThrow("Candidate batch does not exist");
      await expect(
        scoreCandidateBatchStep("job", "token", "saved", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "saved" });
      await expect(
        scoreCandidateBatchStep("job", "token", "unknown", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "unknown" });
      await expect(
        scoreCandidateBatchStep("job", "token", "failed", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "failed", errorCode: "candidate-batch-failed" });
      expect(mocks.scoreArticlesById).not.toHaveBeenCalled();
    });

    it("fails a repeatedly attempted batch after the shared slot wait limit", async () => {
      mocks.getCandidateBatch.mockResolvedValue({
        id: "limited",
        status: "pending",
        attemptCount: 2,
        resultJson: null,
      });
      mocks.claimCandidateBatch.mockResolvedValue({
        id: "limited",
        status: "running",
        attemptCount: 2,
        resultJson: null,
      });
      mocks.getBatchCandidates.mockResolvedValue([
        { id: "candidate", payloadJson: JSON.stringify({ title: "Article" }) },
      ]);
      mocks.scoreArticlesById.mockRejectedValue(new GeminiSlotWaitError(true, 1_000, 1));
      mocks.markCandidateBatchFailed.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job", "token", "limited", 0, "collection_complete", 1),
      ).resolves.toEqual({ kind: "failed", errorCode: "candidate-batch-attempt-limit" });
      expect(mocks.markCandidateBatchFailed).toHaveBeenCalledWith(
        "job",
        "token",
        "limited",
        "candidate-batch-attempt-limit",
        2,
      );
    });

    it("resumes persistence when the result checkpoint committed before its response was lost", async () => {
      mocks.getCandidateBatch
        .mockResolvedValueOnce({
          id: "ready",
          status: "pending",
          attemptCount: 1,
          resultJson: null,
        })
        .mockResolvedValueOnce({
          id: "ready",
          status: "result_ready",
          attemptCount: 1,
          resultJson: JSON.stringify({ candidate: { summary: "ok" } }),
        });
      mocks.claimCandidateBatch.mockResolvedValue({
        id: "ready",
        status: "running",
        attemptCount: 1,
        resultJson: null,
      });
      mocks.getBatchCandidates.mockResolvedValue([
        { id: "candidate", payloadJson: JSON.stringify({ title: "Article" }) },
      ]);
      mocks.scoreArticlesById.mockResolvedValue([{ id: "candidate", score: { summary: "ok" } }]);
      mocks.storeCandidateBatchResult.mockResolvedValue(false);
      mocks.persistIdentifiedCandidateBatch.mockResolvedValue(undefined);
      mocks.markCandidateBatchSaved.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job", "token", "ready", 0, "collection_complete", 1),
      ).resolves.toEqual({ kind: "saved" });
      expect(mocks.persistIdentifiedCandidateBatch).toHaveBeenCalledOnce();
    });

    it("leaves the batch unknown when a rejected result checkpoint is not durable", async () => {
      mocks.getCandidateBatch
        .mockResolvedValueOnce({
          id: "uncertain",
          status: "pending",
          attemptCount: 1,
          resultJson: null,
        })
        .mockResolvedValueOnce({ id: "uncertain", status: "running", attemptCount: 1 });
      mocks.claimCandidateBatch.mockResolvedValue({
        id: "uncertain",
        status: "running",
        attemptCount: 1,
        resultJson: null,
      });
      mocks.getBatchCandidates.mockResolvedValue([
        { id: "candidate", payloadJson: JSON.stringify({ title: "Article" }) },
      ]);
      mocks.scoreArticlesById.mockResolvedValue([{ id: "candidate", score: { summary: "ok" } }]);
      mocks.storeCandidateBatchResult.mockResolvedValue(false);
      mocks.markCandidateBatchUnknown.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job", "token", "uncertain", 0, "collection_complete", 1),
      ).resolves.toEqual({ kind: "unknown" });
      expect(mocks.markCandidateBatchUnknown).toHaveBeenCalledWith(
        "job",
        "token",
        "uncertain",
        "candidate-result-checkpoint-unknown",
        1,
      );
    });

    it("replays a lost claim response from the current durable batch status", async () => {
      mocks.getCandidateBatch
        .mockResolvedValueOnce({ id: "saved", status: "pending" })
        .mockResolvedValueOnce({ id: "saved", status: "saved" })
        .mockResolvedValueOnce({ id: "ready", status: "pending" })
        .mockResolvedValueOnce({
          id: "ready",
          status: "result_ready",
          resultJson: JSON.stringify({
            c1: { summary: "s", usefulness: 2, ntt_relevance: 3, reason: "r" },
          }),
          attemptCount: 1,
        });
      mocks.claimCandidateBatch.mockResolvedValue(null);
      mocks.persistIdentifiedCandidateBatch.mockResolvedValue(undefined);
      mocks.markCandidateBatchSaved.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job", "token", "saved", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "saved" });
      await expect(
        scoreCandidateBatchStep("job", "token", "ready", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "saved" });
      expect(mocks.persistIdentifiedCandidateBatch).toHaveBeenCalledOnce();
      expect(mocks.scoreArticlesById).not.toHaveBeenCalled();
    });

    it("marks a lost running batch claim as ambiguous", async () => {
      mocks.getCandidateBatch
        .mockResolvedValueOnce({ id: "running", status: "pending" })
        .mockResolvedValueOnce({ id: "running", status: "running", attemptCount: 2 });
      mocks.claimCandidateBatch.mockResolvedValue(null);
      mocks.markCandidateBatchUnknown.mockResolvedValue(true);

      await expect(
        scoreCandidateBatchStep("job", "token", "running", 0, "collection_complete", 0),
      ).resolves.toEqual({ kind: "unknown" });
      expect(mocks.markCandidateBatchUnknown).toHaveBeenCalledWith(
        "job",
        "token",
        "running",
        "batch-replay-ambiguous",
        2,
      );
    });

    it("delegates durable list reads and accepts an idempotent retry response", async () => {
      mocks.listCandidateBatches.mockResolvedValue([{ id: "b1", status: "pending" }]);
      mocks.listRefreshJobCandidates.mockResolvedValue([{ id: "c1", status: "pending" }]);
      mocks.summarizePendingCandidateSignatures.mockResolvedValue([
        { scoringSignature: "sig", candidateCount: 1, firstOrdinal: 0 },
      ]);
      mocks.retryFailedCandidateBatch.mockResolvedValue(true);

      await expect(listCandidateBatchesStep("job", "token")).resolves.toEqual([
        { id: "b1", status: "pending" },
      ]);
      await expect(listRefreshJobCandidatesStep("job", "token", ["pending"])).resolves.toEqual([
        { id: "c1", status: "pending" },
      ]);
      await expect(summarizePendingCandidateSignaturesStep("job", "token")).resolves.toHaveLength(
        1,
      );
      await expect(retryFailedCandidateBatchStep("job", "token", "b1")).resolves.toBe(true);
    });
  });
});
