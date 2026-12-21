import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: (callback: (...args: never[]) => unknown) => callback,
}));

import { db } from "@/lib/db";
import {
  getAllArticles,
  getScoredArticles,
  getScoredArticlesCached,
  getScoringStateByUrls,
  getTablePage,
} from "@/lib/db/query/article-queries";
import { getFavoriteArticlesCached } from "@/lib/db/repository/favorite-repository";
import {
  getLatestPreferenceProfile,
  getLatestPreferenceProfileCached,
} from "@/lib/db/query/preference-queries";

afterEach(() => vi.restoreAllMocks());

describe("database query fallbacks", () => {
  it("returns safe empty values when article queries fail", async () => {
    vi.spyOn(db, "select").mockImplementation(() => {
      throw new Error("database unavailable");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(getScoredArticles()).resolves.toEqual([]);
    await expect(getAllArticles()).resolves.toEqual([]);
    await expect(getScoringStateByUrls(["https://example.com"])).resolves.toEqual(new Map());
    await expect(getTablePage("articles", { offset: 0, limit: 10 })).resolves.toEqual({
      rows: [],
      total: 0,
    });
    await expect(getTablePage("invalid" as never, { offset: 0, limit: 10 })).resolves.toEqual({
      rows: [],
      total: 0,
    });
  });

  it("exposes the cached article and preference query wrappers", async () => {
    await expect(getScoredArticlesCached()).resolves.toEqual(expect.any(Array));
    await expect(getLatestPreferenceProfileCached()).resolves.toBeNull();
    await expect(getFavoriteArticlesCached()).resolves.toEqual(expect.any(Array));
  });

  it("returns null for invalid stored preference profiles", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const row = {
      id: 1,
      version: 1,
      analysis: "{",
      promptSection: "",
      favoriteCount: 0,
      favoriteMaxId: 0,
      notForMeCount: 0,
      notForMeMaxId: 0,
      model: "test",
      createdAt: "2026-01-01",
    };
    vi.spyOn(db, "select").mockReturnValue({
      from: () => ({
        orderBy: () => ({
          limit: async () => [row],
        }),
      }),
    } as never);

    await expect(getLatestPreferenceProfile()).resolves.toBeNull();
  });

  it("returns null when stored preference JSON does not match the profile schema", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const row = {
      id: 2,
      version: 1,
      analysis: "{}",
      promptSection: "",
      favoriteCount: 0,
      favoriteMaxId: 0,
      notForMeCount: 0,
      notForMeMaxId: 0,
      model: "test",
      createdAt: "2026-01-01",
    };
    vi.spyOn(db, "select").mockReturnValue({
      from: () => ({
        orderBy: () => ({
          limit: async () => [row],
        }),
      }),
    } as never);

    await expect(getLatestPreferenceProfile()).resolves.toBeNull();
  });

  it("returns null when preference profile storage is unavailable", async () => {
    vi.spyOn(db, "select").mockImplementation(() => {
      throw new Error("database unavailable");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(getLatestPreferenceProfile()).resolves.toBeNull();
  });
});
