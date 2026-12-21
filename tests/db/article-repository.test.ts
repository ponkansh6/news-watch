import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import {
  deleteStaleLowScored,
  refreshRecencyForSources,
  upsertArticles,
  type ArticleInsert,
} from "@/lib/db/repository/article-repository";
import { articles } from "@/lib/db/schema";

afterEach(() => vi.restoreAllMocks());

const article: ArticleInsert = {
  title: "Article",
  description: null,
  url: "https://example.com/article",
  urlToImage: null,
  publishedAt: "2025-01-01T00:00:00.000Z",
  sourceName: "Zenn",
  sourceId: "zenn",
  author: null,
  keyword: null,
  summary: null,
  relevance: 4,
  usefulness: 5,
  recency: 2,
  reason: null,
  scoredAt: null,
  score: 5,
};

describe("article repository defensive paths", () => {
  it("accepts an empty upsert batch and reports URLs when fallback logging fails", async () => {
    await expect(upsertArticles([])).resolves.toEqual({ succeeded: [], failed: [] });

    vi.spyOn(db, "batch").mockRejectedValue(new Error("batch unavailable"));
    vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(upsertArticles([article])).resolves.toEqual({
      succeeded: [],
      failed: [article.url],
    });
  });

  it("keeps stale cleanup non-fatal when the database rejects the delete", async () => {
    vi.spyOn(db, "delete").mockImplementation(() => {
      throw new Error("database unavailable");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(deleteStaleLowScored(2, 30)).resolves.toBeUndefined();
  });

  it("returns zero on selection failure unless strict mode is requested", async () => {
    const failure = new Error("database unavailable");
    vi.spyOn(db, "select").mockImplementation(() => {
      throw failure;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(refreshRecencyForSources(["zenn"], [])).resolves.toBe(0);
    await expect(refreshRecencyForSources(["zenn"], [], { strict: true })).rejects.toBe(failure);
  });

  it("skips null scores and returns zero when individual recency updates fail", async () => {
    const rows = [
      {
        url: "https://example.com/unscored",
        recency: null,
        score: null,
        publishedAt: "2025-01-01",
      },
      { url: article.url, recency: null, score: 5, publishedAt: article.publishedAt },
    ];
    vi.spyOn(db, "select").mockReturnValue({
      from: () => ({ where: async () => rows }),
    } as never);
    vi.spyOn(db, "batch").mockRejectedValue(new Error("batch update unavailable"));
    vi.spyOn(db, "update").mockImplementation(() => {
      throw new Error("article update unavailable");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(refreshRecencyForSources(["zenn"], [])).resolves.toBe(0);
    expect(db.update).toHaveBeenCalledWith(articles);
  });

  it("reports incomplete recency refresh when strict fallback updates fail", async () => {
    vi.spyOn(db, "select").mockReturnValue({
      from: () => ({
        where: async () => [
          { url: article.url, recency: null, score: 5, publishedAt: article.publishedAt },
        ],
      }),
    } as never);
    vi.spyOn(db, "batch").mockRejectedValue(new Error("batch update unavailable"));
    vi.spyOn(db, "update").mockImplementation(() => {
      throw new Error("article update unavailable");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(refreshRecencyForSources(["zenn"], [], { strict: true })).rejects.toThrow(
      "recency_refresh_incomplete",
    );
  });
});
