import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { scoreAndSaveTagged } from "@/lib/score-pipeline";
import * as llmMod from "@/lib/llm";

vi.mock("@/lib/llm", () => ({
  scoreArticles: vi.fn(),
  buildPreferencePromptSection: vi.fn(() => ""),
}));

vi.mock("@/lib/db", () => ({
  upsertArticles: vi.fn(),
  getLatestPreferenceProfile: vi.fn().mockResolvedValue(null),
}));

describe("score-pipeline-resilience", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(llmMod.buildPreferencePromptSection).mockReturnValue("");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("returns zero without requesting an LLM batch for an empty input", async () => {
    await expect(scoreAndSaveTagged([])).resolves.toBe(0);
    expect(llmMod.scoreArticles).not.toHaveBeenCalled();
  });

  test("waits for an active batch before scheduling beyond the concurrency limit", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(llmMod.scoreArticles).mockImplementation(async (batch) => {
      await gate;
      return batch.map(() => ({ summary: "s", usefulness: 1, ntt_relevance: 1, reason: "r" }));
    });
    const { upsertArticles } = await import("@/lib/db");
    vi.mocked(upsertArticles).mockImplementation(async (rows) => ({
      succeeded: rows.map((row) => row.url),
      failed: [],
    }));
    const articles = Array.from({ length: 120 }, (_, index) => ({
      title: `Article ${index}`,
      description: "Description",
      url: `https://example.com/${index}`,
      urlToImage: null,
      publishedAt: new Date().toISOString(),
      sourceName: "Source",
      sourceId: "src",
      author: null,
    }));

    try {
      const scoring = scoreAndSaveTagged(articles, { preferenceSection: "" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(llmMod.scoreArticles).toHaveBeenCalledTimes(5);
      release();
      await vi.runAllTimersAsync();
      await expect(scoring).resolves.toBe(120);
      expect(llmMod.scoreArticles).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  test("catches and logs an unexpected batch rejection from an error callback", async () => {
    vi.mocked(llmMod.scoreArticles).mockResolvedValueOnce([]);
    const error = new Error("callback failed");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const article = {
      title: "Test",
      description: "Description",
      url: "https://example.com/callback-error",
      urlToImage: null,
      publishedAt: new Date().toISOString(),
      sourceName: "Source",
      sourceId: "src",
      author: null,
    };

    await expect(
      scoreAndSaveTagged([article], {
        onScoringError: () => {
          throw error;
        },
      }),
    ).resolves.toBe(0);
    expect(errorSpy).toHaveBeenCalledWith("[pipeline] Unexpected batch scoring failure:", error);
  });

  test("scoreArticles failure does not throw in scoreAndSaveTagged and returns 0", async () => {
    vi.mocked(llmMod.scoreArticles).mockRejectedValueOnce(new Error("LLM failure"));

    const articles = [
      {
        title: "Test",
        description: "Desc",
        url: "https://example.com/1",
        urlToImage: null,
        publishedAt: new Date().toISOString(),
        sourceName: "Source",
        sourceId: "src",
        author: "Author",
      },
    ];

    const onScoringError = vi.fn();
    const result = await scoreAndSaveTagged(articles, { onScoringError });
    expect(result).toBe(0);
    expect(onScoringError).toHaveBeenCalledWith("LLM failure");
  });

  test("reports an article whose LLM result is null", async () => {
    vi.mocked(llmMod.scoreArticles).mockResolvedValueOnce([null]);
    const { upsertArticles } = await import("@/lib/db");
    vi.mocked(upsertArticles).mockResolvedValueOnce({ succeeded: [], failed: [] } as never);
    const onScoringError = vi.fn();
    const articles = [
      {
        title: "Test",
        description: "Desc",
        url: "https://example.com/1",
        urlToImage: null,
        publishedAt: new Date().toISOString(),
        sourceName: "Source",
        sourceId: "src",
        author: "Author",
      },
    ];

    await scoreAndSaveTagged(articles, { onScoringError });

    expect(onScoringError).toHaveBeenCalledWith("LLM returned no scoring result for an article");
    expect(upsertArticles).not.toHaveBeenCalled();
  });

  test("leaves articles unscored when the pipeline deadline expires before their batch", async () => {
    const articles = [
      {
        title: "Test",
        description: "Desc",
        url: "https://example.com/deadline",
        urlToImage: null,
        publishedAt: new Date().toISOString(),
        sourceName: "Source",
        sourceId: "src",
        author: "Author",
      },
    ];
    let clockReads = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (clockReads++ === 0 ? 0 : 60_000));
    const { upsertArticles } = await import("@/lib/db");
    const onScoringError = vi.fn();

    await scoreAndSaveTagged(articles, { onScoringError });

    expect(llmMod.scoreArticles).not.toHaveBeenCalled();
    expect(upsertArticles).not.toHaveBeenCalled();
    expect(onScoringError).toHaveBeenCalledWith("Scoring deadline exceeded");
  });

  test("preserves successful LLM scoring when article persistence fails", async () => {
    vi.mocked(llmMod.scoreArticles).mockResolvedValueOnce([{} as never]);
    const { upsertArticles } = await import("@/lib/db");
    vi.mocked(upsertArticles).mockRejectedValueOnce(new Error("database unavailable"));
    const onScoringSuccess = vi.fn();
    const onScoringError = vi.fn();
    const articles = [
      {
        title: "Test",
        description: "Desc",
        url: "https://example.com/1",
        urlToImage: null,
        publishedAt: new Date().toISOString(),
        sourceName: "Source",
        sourceId: "src",
        author: "Author",
      },
    ];

    const result = await scoreAndSaveTagged(articles, { onScoringSuccess, onScoringError });

    expect(result).toBe(0);
    expect(onScoringSuccess).toHaveBeenCalledOnce();
    expect(onScoringError).toHaveBeenCalledWith("database unavailable");
  });

  test("starts each batch five seconds apart without waiting for the previous response", async () => {
    const firstBatch = Array.from({ length: 20 }, (_, index) => ({
      title: `Article ${index}`,
      description: "Description",
      url: `https://example.com/${index}`,
      urlToImage: null,
      publishedAt: new Date().toISOString(),
      sourceName: "Source",
      sourceId: "src",
      author: "Author",
    }));
    const articles = [
      ...firstBatch,
      { ...firstBatch[0], title: "Article 20", url: "https://example.com/20" },
    ];

    let resolveFirstBatch!: (results: never[]) => void;
    const firstBatchResult = new Promise<never[]>((resolve) => {
      resolveFirstBatch = resolve;
    });
    const scoreArticles = vi.mocked(llmMod.scoreArticles);
    scoreArticles.mockReturnValueOnce(firstBatchResult);
    scoreArticles.mockResolvedValueOnce([{} as never]);

    const { upsertArticles } = await import("@/lib/db");
    vi.mocked(upsertArticles).mockImplementation(async (rows) => ({
      succeeded: rows.map((row) => row.url),
      failed: [],
    }));

    vi.useFakeTimers();
    try {
      const scoring = scoreAndSaveTagged(articles, { preferenceSection: "" });
      expect(scoreArticles).toHaveBeenCalledOnce();
      expect(scoreArticles.mock.calls[0][0]).toHaveLength(20);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(scoreArticles).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(scoreArticles).toHaveBeenCalledTimes(2);
      expect(scoreArticles.mock.calls[1][0]).toHaveLength(1);

      resolveFirstBatch(Array.from({ length: 20 }, () => ({}) as never));
      const savedCount = await scoring;
      expect(savedCount).toBe(21);
    } finally {
      vi.useRealTimers();
    }
  });
});
