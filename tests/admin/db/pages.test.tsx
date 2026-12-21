// @vitest-environment happy-dom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "../../lib/test-utils";
import { notFound, useRouter, useSearchParams } from "next/navigation";
import { getTableCounts, getTablePage } from "@/lib/db";
import AdminDbLandingPage from "@/app/admin/db/page";
import TablePage from "@/app/admin/db/[table]/page";
import ErrorPage from "@/app/admin/db/error";
import AdminDbLayout from "@/app/admin/db/layout";
import { getAllowedSortColumns, TABLE_CONFIG } from "@/app/admin/db/lib/table-config";

vi.mock("@/lib/db", () => ({
  getTableCounts: vi.fn(),
  getTablePage: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: vi.fn(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() })),
  useSearchParams: vi.fn(() => new URLSearchParams()),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));

describe("database viewer pages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useRouter).mockReturnValue({
      push: vi.fn(),
      replace: vi.fn(),
      refresh: vi.fn(),
    } as never);
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as never);
  });

  it("lists tables and uses zero for absent table counts", async () => {
    vi.mocked(getTableCounts).mockResolvedValue({
      articles: 1200,
      favorites: 4,
      not_for_me: 0,
      preference_profiles: 2,
    } as never);
    const page = await AdminDbLandingPage();
    render(page);
    expect(screen.getByText("1,200")).toBeTruthy();
    expect(screen.getByText("Articles")).toBeTruthy();
    expect(screen.getByText("Favorites")).toBeTruthy();
  });

  it("clamps paging, formats server columns and sanitizes sort direction", async () => {
    vi.mocked(getTablePage).mockResolvedValue({
      rows: [{ id: 3, score: 2.5, publishedAt: null }],
      total: 1,
    } as never);
    const page = await TablePage({
      params: Promise.resolve({ table: "articles" }),
      searchParams: Promise.resolve({ page: "-4", limit: "999", sort: "score", dir: "bad" }),
    });
    expect(getTablePage).toHaveBeenCalledWith("articles", {
      offset: 0,
      limit: 200,
      sort: "score",
      dir: "desc",
    });
    render(page);
    expect(screen.getByText("2.50")).toBeTruthy();
  });

  it("rejects unknown tables", async () => {
    await expect(
      TablePage({
        params: Promise.resolve({ table: "private" }),
        searchParams: Promise.resolve({}),
      }),
    ).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalled();
    expect(getTablePage).not.toHaveBeenCalled();
  });

  it("retries a failed database page and preserves its children through layout", () => {
    const reset = vi.fn();
    const view = render(
      <AdminDbLayout>
        <ErrorPage error={new Error("offline")} reset={reset} />
      </AdminDbLayout>,
    );
    expect(
      view.getByText("データベースの読み込み中にエラーが発生しました。もう一度お試しください。"),
    ).toBeTruthy();
    view.getByRole("button", { name: "再試行する" }).click();
    expect(reset).toHaveBeenCalled();
  });

  it("defines sortable columns for supported tables and falls back for unknown ones", () => {
    expect(getAllowedSortColumns("favorites")).toContain("articleId");
    expect(getAllowedSortColumns("unknown")).toEqual(["id"]);
    expect(
      TABLE_CONFIG.articles.columns.find((column) => column.key === "score")?.format?.(1.234),
    ).toBe("1.23");
    expect(
      TABLE_CONFIG.articles.columns.find((column) => column.key === "score")?.format?.(null),
    ).toBe("—");
  });
});
