import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import {
  getFavoriteArticles,
  getFavoriteIds,
  getFavoriteStats,
  toggleFavorite,
} from "@/lib/db/repository/favorite-repository";
import {
  getNotForMeArticles,
  getNotForMeStats,
  toggleNotForMe,
} from "@/lib/db/repository/not-for-me-repository";
import { savePreferenceProfile } from "@/lib/db/repository/preference-repository";
import {
  deleteLowScoredArticles,
  upsertArticles,
  type ArticleInsert,
} from "@/lib/db/repository/article-repository";

afterEach(() => vi.restoreAllMocks());

describe("database user-data failure behavior", () => {
  it("falls back to zero favorite statistics when the aggregate has no row", async () => {
    vi.spyOn(db, "select").mockReturnValue({ from: async () => [] } as never);
    await expect(getFavoriteStats()).resolves.toEqual({ count: 0, maxId: 0 });
  });

  it("returns zero not-for-me statistics when the aggregate has no row", async () => {
    vi.spyOn(db, "select").mockReturnValue({ from: async () => [] } as never);
    await expect(getNotForMeStats()).resolves.toEqual({ count: 0, maxId: 0 });
  });

  it("returns safe empty values when favorite reads fail and propagates toggle failures", async () => {
    const failure = new Error("database unavailable");
    vi.spyOn(db, "select").mockImplementation(() => {
      throw failure;
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(getFavoriteIds()).resolves.toEqual([]);
    await expect(getFavoriteArticles()).resolves.toEqual([]);
    await expect(getFavoriteStats()).resolves.toEqual({ count: 0, maxId: 0 });
    await expect(toggleFavorite(7)).rejects.toBe(failure);
  });

  it("returns safe empty values when not-for-me reads fail and propagates toggle failures", async () => {
    const failure = new Error("database unavailable");
    vi.spyOn(db, "select").mockImplementation(() => {
      throw failure;
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(getNotForMeArticles()).resolves.toEqual([]);
    await expect(getNotForMeStats()).resolves.toEqual({ count: 0, maxId: 0 });
    await expect(toggleNotForMe(7)).rejects.toBe(failure);
  });

  it("propagates preference profile save failures", async () => {
    const failure = new Error("database unavailable");
    vi.spyOn(db, "insert").mockImplementation(() => {
      throw failure;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      savePreferenceProfile({
        analysis: {} as never,
        promptSection: "",
        favoriteCount: 0,
        favoriteMaxId: 0,
        notForMeCount: 0,
        notForMeMaxId: 0,
        model: "test",
      }),
    ).rejects.toBe(failure);
  });

  it("returns the documented fallback id when a preference insert returns no row", async () => {
    vi.spyOn(db, "insert").mockReturnValue({
      values: () => ({ returning: async () => [] }),
    } as never);
    await expect(
      savePreferenceProfile({
        analysis: {} as never,
        promptSection: "",
        favoriteCount: 0,
        favoriteMaxId: 0,
        notForMeCount: 0,
        notForMeMaxId: 0,
        model: "test",
      }),
    ).resolves.toBe(0);
  });

  it("reports every article as failed when batch and individual writes fail", async () => {
    const failure = new Error("database unavailable");
    vi.spyOn(db, "batch").mockRejectedValue(failure);
    vi.spyOn(db, "insert").mockImplementation(() => {
      throw failure;
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const article = {
      title: "Article",
      description: null,
      url: "https://example.com/article",
      urlToImage: null,
      publishedAt: "2026-01-01T00:00:00Z",
      sourceName: "Zenn",
      sourceId: "zenn",
      author: null,
      keyword: null,
      summary: null,
      relevance: null,
      usefulness: null,
      recency: null,
      reason: null,
      scoredAt: null,
      score: null,
    } satisfies ArticleInsert;

    await expect(upsertArticles([article])).resolves.toEqual({
      succeeded: [],
      failed: [article.url],
    });
  });

  it("keeps deletion failure non-fatal for article maintenance", async () => {
    vi.spyOn(db, "delete").mockImplementation(() => {
      throw new Error("database unavailable");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(deleteLowScoredArticles(1)).resolves.toBeUndefined();
  });
});
