import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  adapter: vi.fn(),
  profile: vi.fn(),
  select: vi.fn(),
  score: vi.fn(),
  refresh: vi.fn(),
  gc: vi.fn(),
  candidates: vi.fn(),
  batches: vi.fn(),
  upsert: vi.fn(),
  stage: vi.fn(),
  metric: vi.fn(),
}));

vi.mock("@/lib/news/registry", () => ({ getSourceAdapter: mocks.adapter }));
vi.mock("@/lib/db", () => ({
  getLatestPreferenceProfile: mocks.profile,
  refreshRecencyForSources: mocks.refresh,
  upsertArticles: mocks.upsert,
}));
vi.mock("@/lib/llm", () => ({ buildPreferencePromptSection: () => "" }));
vi.mock("@/lib/score-pipeline", () => ({ scoreAndSaveTagged: mocks.score }));
vi.mock("@/app/api/fetch-news/pipeline/maintenance", () => ({
  cleanupOrphaned: vi.fn(),
  refreshRecency: vi.fn(),
  gcStaleArticles: mocks.gc,
}));
vi.mock("@/app/api/fetch-news/pipeline/select", () => ({ selectForScoring: mocks.select }));
vi.mock("@/lib/db/repository/refresh-candidate-repository", () => ({
  getBatchCandidates: mocks.batches,
  listRefreshJobCandidates: mocks.candidates,
  stageRefreshCandidates: mocks.stage,
}));

import {
  AdapterStartCheckpointError,
  collectRefreshCandidates,
  fetchSource,
  persistIdentifiedCandidateBatch,
  refreshStagedSourceRecency,
} from "@/lib/news/fetch-service";

describe("fetch service durable operations", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rejects before starting an adapter when its checkpoint cannot be saved", async () => {
    mocks.adapter.mockReturnValue({ id: "zenn", fetch: vi.fn() });
    mocks.profile.mockResolvedValue(null);
    await expect(
      fetchSource("zenn", undefined, { beforeAdapterStart: async () => false }),
    ).rejects.toBeInstanceOf(AdapterStartCheckpointError);
    expect(mocks.adapter.mock.results[0].value.fetch).not.toHaveBeenCalled();
  });

  it("rejects when no adapter is registered for a source", async () => {
    mocks.adapter.mockReturnValue(undefined);
    await expect(fetchSource("unknown" as never)).rejects.toThrow("Unsupported source: unknown");
  });

  it("waits for the adapter request when its start checkpoint returns false", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("network"));
    mocks.adapter.mockReturnValue({ id: "zenn", fetch });
    mocks.profile.mockResolvedValue(null);

    await expect(
      fetchSource("zenn", undefined, { onAdapterStart: async () => false }),
    ).rejects.toBeInstanceOf(AdapterStartCheckpointError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("continues collection after the adapter-start checkpoint is durably accepted", async () => {
    const fetch = vi.fn().mockResolvedValue([]);
    mocks.adapter.mockReturnValue({ id: "zenn", fetch });
    mocks.profile.mockResolvedValue(null);
    mocks.select.mockResolvedValue({ toScore: [], skipped: [], deferred: [] });

    const result = await fetchSource("zenn", undefined, {
      onAdapterStart: async () => true,
    });

    expect(result.results[0]?.fetched).toBe(0);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("waits for a rejected adapter request before reporting a failed start checkpoint", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("network"));
    mocks.adapter.mockReturnValue({ id: "zenn", fetch });
    mocks.profile.mockResolvedValue(null);
    await expect(
      fetchSource("zenn", undefined, {
        onAdapterStart: async () => {
          throw new Error("db");
        },
      }),
    ).rejects.toBeInstanceOf(AdapterStartCheckpointError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("deduplicates normalized URLs and preserves distinct invalid URL values", async () => {
    mocks.adapter.mockReturnValue({
      id: "zenn",
      fetch: async () => [
        { url: "https://example.com/a" },
        { url: "https://EXAMPLE.com/a" },
        { url: "invalid-url" },
        { url: "invalid-url" },
        { url: "another-invalid-url" },
      ],
      toArticle: (item: { url: string }) => ({
        title: item.url,
        description: null,
        url: item.url,
        urlToImage: null,
        publishedAt: "date",
        sourceName: "Zenn",
        sourceId: "zenn",
        author: null,
      }),
    });
    mocks.profile.mockResolvedValue(null);
    mocks.select.mockResolvedValue({ toScore: [], skipped: [], deferred: [] });
    mocks.gc.mockResolvedValue(undefined);
    const result = await fetchSource("zenn");
    expect(result.results[0].fetched).toBe(3);
  });

  it("aborts candidate collection when its adapter-start checkpoint fails", async () => {
    const fetchForWorkflow = vi.fn().mockRejectedValue(new Error("network"));
    mocks.adapter.mockReturnValue({
      id: "zenn",
      fetch: vi.fn(),
      fetchForWorkflow,
      toArticle: vi.fn(),
    });
    mocks.profile.mockResolvedValue(null);
    await expect(
      collectRefreshCandidates("zenn", "job", "token", {
        strictAdapterErrors: true,
        sourceAttemptCount: 1,
        onAdapterStart: async () => {
          throw new Error("checkpoint");
        },
      }),
    ).rejects.toBeInstanceOf(AdapterStartCheckpointError);
    expect(fetchForWorkflow).toHaveBeenCalledOnce();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it("rejects candidate collection for unregistered sources and declined checkpoints", async () => {
    mocks.adapter.mockReturnValue(undefined);
    await expect(
      collectRefreshCandidates("unknown" as never, "job", "token", { sourceAttemptCount: 1 }),
    ).rejects.toThrow("Unsupported source: unknown");

    mocks.adapter.mockReturnValue({ id: "zenn", fetchForWorkflow: vi.fn() });
    mocks.profile.mockResolvedValue(null);
    await expect(
      collectRefreshCandidates("zenn", "job", "token", {
        sourceAttemptCount: 1,
        beforeAdapterStart: async () => false,
      }),
    ).rejects.toBeInstanceOf(AdapterStartCheckpointError);
  });

  it("stages candidates after successful collection and selection", async () => {
    mocks.adapter.mockReturnValue({
      id: "zenn",
      fetch: vi.fn().mockResolvedValue([{ url: "https://example.com/a", title: "A" }]),
      fetchForWorkflow: vi.fn(),
      toArticle: (item: { url: string; title: string }) => ({
        title: item.title,
        description: null,
        url: item.url,
        urlToImage: null,
        publishedAt: "date",
        sourceName: "Zenn",
        sourceId: "zenn",
        author: null,
      }),
    });
    mocks.profile.mockResolvedValue(null);
    mocks.select.mockResolvedValue({
      toScore: [
        { title: "A", description: null, url: "https://example.com/a", publishedAt: "date" },
      ],
      skipped: [],
      deferred: [],
    });
    mocks.stage.mockResolvedValue(undefined);
    await expect(
      collectRefreshCandidates("zenn", "job", "token", { sourceAttemptCount: 2 }),
    ).resolves.toMatchObject({ fetched: 1, selected: 1, deferred: 0 });
    expect(mocks.stage).toHaveBeenCalledOnce();
  });

  it("refreshes only staged candidates belonging to the requested source", async () => {
    mocks.candidates.mockResolvedValue([
      { sourceIdsJson: '["zenn"]', payloadJson: '{"url":"https://a"}' },
      { sourceIdsJson: '["qiita"]', payloadJson: '{"url":"https://b"}' },
      { sourceIdsJson: '["zenn"]', payloadJson: '{"title":"no url"}' },
    ]);
    mocks.refresh.mockResolvedValue(2);
    await expect(refreshStagedSourceRecency("job", "token", "zenn", 1)).resolves.toBe(2);
    expect(mocks.refresh).toHaveBeenCalledWith(["zenn"], ["https://a"], { strict: true });
  });

  it("rejects incomplete durable score sets and partial article persistence", async () => {
    mocks.batches.mockResolvedValue([
      {
        id: "candidate-1",
        representativeSourceId: "zenn",
        payloadJson: '{"title":"A","url":"https://a"}',
        contentHash: "hash",
        scoringSignature: "sig",
      },
    ]);
    await expect(persistIdentifiedCandidateBatch("job", "token", "batch", [])).rejects.toThrow(
      "candidate_batch_persist_count_mismatch",
    );
    await expect(
      persistIdentifiedCandidateBatch("job", "token", "batch", [
        { id: "missing", score: {} as never },
      ]),
    ).rejects.toThrow("candidate_batch_score_missing");
    mocks.upsert.mockResolvedValue({ succeeded: [], failed: ["https://a"] });
    await expect(
      persistIdentifiedCandidateBatch("job", "token", "batch", [
        { id: "candidate-1", score: {} as never },
      ]),
    ).rejects.toThrow("candidate_batch_article_persistence_failed");
  });

  it("returns the count of successfully persisted identified articles", async () => {
    mocks.batches.mockResolvedValue([
      {
        id: "candidate-1",
        representativeSourceId: "zenn",
        payloadJson: '{"title":"A","url":"https://a"}',
        contentHash: "hash",
        scoringSignature: "sig",
      },
    ]);
    mocks.upsert.mockResolvedValue({ succeeded: ["https://a"], failed: [] });

    await expect(
      persistIdentifiedCandidateBatch("job", "token", "batch", [
        {
          id: "candidate-1",
          score: { summary: "summary", usefulness: 3, ntt_relevance: 1, reason: "reason" },
        },
      ]),
    ).resolves.toBe(1);
  });
});
