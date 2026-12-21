// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "../lib/test-utils";

const { getFavoriteArticlesCached, getLatestPreferenceProfileCached } = vi.hoisted(() => ({
  getFavoriteArticlesCached: vi.fn(),
  getLatestPreferenceProfileCached: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  getFavoriteArticlesCached,
  getLatestPreferenceProfileCached,
}));
vi.mock("@/components/article/article-list", () => ({
  ArticleList: ({ articles }: { articles: Array<{ title: string }> }) => (
    <div>{articles.map((article) => article.title).join(", ")}</div>
  ),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import BookmarksPage from "@/app/bookmarks/page";

describe("bookmarks page", () => {
  it("renders the empty state without an existing preference profile", async () => {
    getFavoriteArticlesCached.mockResolvedValue([]);
    getLatestPreferenceProfileCached.mockResolvedValue(null);

    render(await BookmarksPage());

    expect(screen.getByText("0 件のお気に入り")).toBeTruthy();
    expect(screen.getByText("お気に入りの記事がまだありません")).toBeTruthy();
    expect(screen.queryByText("嗜好プロファイル")).toBeNull();
  });

  it("renders articles and profile changes with themes", async () => {
    getFavoriteArticlesCached.mockResolvedValue([{ title: "保存した記事" }]);
    getLatestPreferenceProfileCached.mockResolvedValue({
      createdAt: "2025-01-01T00:00:00.000Z",
      analysis: { summary: "要約", themes: ["TypeScript"] },
      favoriteCount: 2,
      model: "test-model",
    });

    render(await BookmarksPage());

    expect(screen.getByText("保存した記事")).toBeTruthy();
    expect(screen.getByText("要約")).toBeTruthy();
    expect(screen.getByText("TypeScript")).toBeTruthy();
    expect(screen.getByText(/変化があります/)).toBeTruthy();
    expect(screen.getByText("モデル: test-model")).toBeTruthy();
  });
});
