import { beforeEach, describe, expect, it, vi } from "vitest";

const { callGemini, scoreArticle } = vi.hoisted(() => ({
  callGemini: vi.fn(),
  scoreArticle: vi.fn(),
}));

vi.mock("@/lib/llm/client", () => ({
  callGemini,
  backoffMs: () => 0,
  GeminiSlotWaitError: class GeminiSlotWaitError extends Error {
    constructor(
      readonly recoverable: boolean,
      readonly retryAfterMs: number | undefined,
      readonly attemptsSent: number,
    ) {
      super("slot wait");
    }
  },
}));
vi.mock("@/lib/llm/single", () => ({ scoreArticle }));

import { scoreArticles } from "@/lib/llm/batch";

describe("scoreArticles response handling", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("fills blank optional text and pads missing article scores with null", async () => {
    callGemini.mockResolvedValue(
      JSON.stringify([{ summary: "", usefulness: 4, ntt_relevance: 2, reason: "" }]),
    );

    await expect(
      scoreArticles(
        [
          { title: "first", description: null },
          { title: "second", description: "description" },
        ],
        "preferences",
      ),
    ).resolves.toEqual([
      { summary: "(no summary)", usefulness: 4, ntt_relevance: 2, reason: "(no reason)" },
      null,
    ]);
    expect(scoreArticle).not.toHaveBeenCalled();
  });

  it("uses sequential scoring when the response cannot be parsed as a batch", async () => {
    callGemini.mockResolvedValue('{"unexpected":true}');
    scoreArticle.mockResolvedValue({
      summary: "fallback",
      usefulness: 3,
      ntt_relevance: 1,
      reason: "ok",
    });

    const articles = [
      { title: "first", description: null },
      { title: "second", description: "description" },
    ];
    await expect(scoreArticles(articles, "preferences", { retries: 0 })).resolves.toEqual([
      { summary: "fallback", usefulness: 3, ntt_relevance: 1, reason: "ok" },
      { summary: "fallback", usefulness: 3, ntt_relevance: 1, reason: "ok" },
    ]);
    expect(scoreArticle).toHaveBeenCalledTimes(2);
  });

  it("normalizes empty summary and reason text in identified responses", async () => {
    const { scoreArticlesById } = await import("@/lib/llm/batch");
    callGemini.mockResolvedValue(
      JSON.stringify({
        results: [{ id: "a", summary: "", usefulness: 4, ntt_relevance: 3, reason: "" }],
      }),
    );

    await expect(
      scoreArticlesById([{ id: "a", title: "article", description: null }], "preferences", {
        retries: 0,
      }),
    ).resolves.toEqual([
      {
        id: "a",
        score: {
          summary: "(no summary)",
          usefulness: 4,
          ntt_relevance: 3,
          reason: "(no reason)",
        },
      },
    ]);
  });

  it("wraps non-Error batch transport failures after the retry budget", async () => {
    const { scoreArticlesById } = await import("@/lib/llm/batch");
    callGemini.mockRejectedValueOnce({ status: 503 });

    await expect(
      scoreArticlesById([{ id: "a", title: "article", description: null }], "", {
        retries: 0,
      }),
    ).rejects.toThrow(
      "Identified batch scoring failed after bounded retries: Invalid identified batch response",
    );
    expect(callGemini).toHaveBeenCalledOnce();
  });

  it("returns early for empty identified batches and rejects oversized or invalid IDs", async () => {
    const { scoreArticlesById } = await import("@/lib/llm/batch");
    await expect(scoreArticlesById([])).resolves.toEqual([]);
    const article = { id: "a", title: "title", description: null };
    await expect(
      scoreArticlesById(Array.from({ length: 51 }, (_, i) => ({ ...article, id: String(i) }))),
    ).rejects.toThrow("at most 50");
    await expect(scoreArticlesById([{ ...article, id: "" }])).rejects.toThrow("empty or duplicate");
    await expect(scoreArticlesById([article, article])).rejects.toThrow("empty or duplicate");
    expect(callGemini).not.toHaveBeenCalled();
  });

  it("rejects unknown, duplicate, and missing identifiers in paid batch responses", async () => {
    const { scoreArticlesById } = await import("@/lib/llm/batch");
    const article = { id: "expected", title: "title", description: null };
    const score = { summary: "summary", usefulness: 3, ntt_relevance: 2, reason: "reason" };

    callGemini.mockResolvedValueOnce(JSON.stringify({ results: [{ id: "unknown", ...score }] }));
    await expect(scoreArticlesById([article], "", { retries: 0 })).rejects.toThrow("unknown id");

    callGemini.mockResolvedValueOnce(
      JSON.stringify({
        results: [
          { id: "expected", ...score },
          { id: "expected", ...score },
        ],
      }),
    );
    await expect(scoreArticlesById([article], "", { retries: 0 })).rejects.toThrow("duplicate id");

    callGemini.mockResolvedValueOnce(JSON.stringify({ results: [] }));
    await expect(scoreArticlesById([article], "", { retries: 0 })).rejects.toThrow("missing ids");
    expect(callGemini).toHaveBeenCalledTimes(3);
  });

  it("stops identified batch retries at the deadline and reports slot contention", async () => {
    const { scoreArticlesById } = await import("@/lib/llm/batch");
    const articles = [{ id: "a", title: "title", description: null }];
    callGemini.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 100);
      return "";
    });
    vi.useFakeTimers();
    const deadline = Date.now() + 50;
    await expect(scoreArticlesById(articles, "", { timeoutMs: 50, retries: 2 })).rejects.toThrow(
      "Identified batch scoring failed after bounded retries",
    );
    expect(Date.now()).toBeGreaterThan(deadline);
    vi.useRealTimers();

    callGemini.mockRejectedValueOnce(
      new (await import("@/lib/llm/client")).GeminiSlotWaitError(true, 25, 0),
    );
    await expect(scoreArticlesById(articles, "", { rateWaitMode: "throw" })).rejects.toMatchObject({
      name: "Error",
      attemptsSent: 0,
      retryAfterMs: 25,
    });
  });

  it("does not start another batch attempt after the deadline", async () => {
    const { scoreArticlesById } = await import("@/lib/llm/batch");
    vi.useFakeTimers();
    callGemini.mockRejectedValueOnce(new Error("temporary response failure"));
    const rejection = expect(
      scoreArticlesById([{ id: "a", title: "title", description: null }], "", {
        timeoutMs: 5,
        retries: 1,
      }),
    ).rejects.toThrow("Identified batch scoring failed after bounded retries");

    await vi.advanceTimersByTimeAsync(5);
    await rejection;
    expect(callGemini).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
