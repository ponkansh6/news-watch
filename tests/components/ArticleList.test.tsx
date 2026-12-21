// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "../lib/test-utils";
import { ArticleList, type ArticleListRow as Article } from "@/components/article/article-list";
import "@testing-library/jest-dom/vitest";

const mockArticles: Article[] = [
  {
    id: 1,
    title: "テスト記事 1",
    url: "https://example.com/1",
    publishedAt: "2026-03-30T00:00:00Z",
    sourceName: "Zenn",
    sourceId: "zenn",
    keyword: "ai",
    keywordLabel: "AI",
    summary: "これは要約1です。",
    relevance: 8.0,
    usefulness: 9.0,
    recency: 7.0,
    score: 8,
    reason: "関連性が高いため",
  },
  {
    id: 2,
    title: "テスト記事 2",
    url: "https://example.com/2",
    publishedAt: "2026-03-30T00:00:00Z",
    sourceName: "Qiita",
    sourceId: "qiita",
    keyword: null,
    keywordLabel: null,
    summary: null,
    relevance: null,
    usefulness: null,
    recency: null,
    score: null,
    reason: null,
  },
];

describe("ArticleList", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders a list of articles with title, source, score, and summary", () => {
    render(<ArticleList articles={mockArticles} />);

    expect(screen.getByText("テスト記事 1")).toBeInTheDocument();
    expect(screen.getByText("Zenn")).toBeInTheDocument();
    expect(screen.getByText("8.0")).toBeInTheDocument();
    expect(screen.getByText("これは要約1です。")).toBeInTheDocument();
  });

  it("handles article with null score gracefully", () => {
    render(<ArticleList articles={mockArticles} />);

    expect(screen.getByText("テスト記事 2")).toBeInTheDocument();
    expect(screen.getByText("Qiita")).toBeInTheDocument();
    // null score badge should display "--"
    expect(screen.getByText("--")).toBeInTheDocument();
  });

  it("renders correct links to source URLs", () => {
    render(<ArticleList articles={mockArticles} />);

    const link1 = screen.getByRole("link", { name: "テスト記事 1" });
    expect(link1).toHaveAttribute("href", "https://example.com/1");
    expect(link1).toHaveAttribute("target", "_blank");
    expect(link1).toHaveAttribute("rel", "noopener noreferrer");

    const link2 = screen.getByRole("link", { name: "テスト記事 2" });
    expect(link2).toHaveAttribute("href", "https://example.com/2");
  });

  it("shows score breakdown tooltip on score badge", async () => {
    render(<ArticleList articles={mockArticles} />);
    const scoreButton = screen.getByRole("button", { name: /スコア 8、高スコア/ });
    expect(scoreButton).toBeInTheDocument();

    fireEvent.click(scoreButton);
    expect(await screen.findByText("関連性 (NTT との関連度)")).toBeInTheDocument();
    expect(screen.getByText(/有用性/)).toBeInTheDocument();
    expect(screen.getByText(/新しさ/)).toBeInTheDocument();
  });

  it("renders with loading state", () => {
    const { container } = render(<ArticleList articles={mockArticles} isLoading={true} />);
    const list = container.querySelector("ul");
    expect(list).toHaveClass("opacity-60");
    expect(list).toHaveAttribute("aria-busy", "true");
  });

  it("renders correctly without articles", () => {
    const { container } = render(<ArticleList articles={[]} />);
    const list = container.querySelector("ul");
    expect(list).toBeInTheDocument();
    expect(list?.children).toHaveLength(0);
  });

  it("renders with empty articles array", () => {
    const { container } = render(<ArticleList articles={[]} />);
    const list = container.querySelector("ul");
    expect(list).toBeInTheDocument();
    expect(list?.children.length).toBe(0);
  });

  it("renders with isLoading prop", () => {
    const { container } = render(<ArticleList articles={mockArticles} isLoading={true} />);
    const list = container.querySelector("ul");
    expect(list).toHaveClass("opacity-60", "pointer-events-none");
  });

  it("clears the favorite confirmation after its display period", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ favorited: true }), { status: 200 })),
    );
    render(<ArticleList articles={mockArticles} />);

    const source = screen.getByText("Zenn");
    for (let tap = 0; tap < 5; tap++) fireEvent.pointerDown(source);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("alert")).toHaveTextContent("お気に入りに登録しました");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("handles pointer up without a swipe start and clears a cancelled swipe", () => {
    render(<ArticleList articles={mockArticles} />);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const title = screen.getByRole("link", { name: "テスト記事 1" }).closest("h3");
    expect(title).toBeTruthy();

    fireEvent.pointerUp(title!, { pointerId: 1, clientX: 30, clientY: 10 });
    fireEvent.pointerDown(title!, { pointerId: 1, clientX: 30, clientY: 10 });
    fireEvent.pointerCancel(title!, { pointerId: 1 });
    fireEvent.pointerUp(title!, { pointerId: 1, clientX: 0, clientY: 10 });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("shows an error when the favorite endpoint returns an invalid response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
    render(<ArticleList articles={mockArticles} />);

    for (let tap = 0; tap < 5; tap++) fireEvent.pointerDown(screen.getByText("Zenn"));

    expect(await screen.findByRole("alert")).toHaveTextContent("サーバーからの応答が不正です");
  });

  it("shows an error when the not-for-me endpoint returns an invalid response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
    render(<ArticleList articles={mockArticles} />);
    const title = screen.getByRole("link", { name: "テスト記事 1" }).closest("h3");
    expect(title).toBeTruthy();

    for (let swipe = 0; swipe < 5; swipe++) {
      fireEvent.pointerDown(title!, { pointerId: swipe + 1, clientX: 100, clientY: 10 });
      fireEvent.pointerUp(title!, { pointerId: swipe + 1, clientX: 40, clientY: 10 });
    }

    expect(await screen.findByRole("alert")).toHaveTextContent("サーバーからの応答が不正です");
  });
});
