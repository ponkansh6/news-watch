// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "../lib/test-utils";
import { renderToStaticMarkup } from "react-dom/server";
import ErrorPage from "@/app/error";
import NotFound from "@/app/not-found";
import AnalyzeButton from "@/app/bookmarks/analyze-button";
import { default as RootLayout } from "@/app/layout";
import "@testing-library/jest-dom/vitest";

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "" }),
  Geist_Mono: () => ({ variable: "" }),
  Noto_Sans_JP: () => ({ variable: "" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/",
}));

describe("shell, error, and bookmark actions", () => {
  it("renders and retries the route error", () => {
    const reset = vi.fn();
    render(<ErrorPage error={new Error("broken")} reset={reset} />);
    fireEvent.click(screen.getByRole("button", { name: "再試行する" }));
    expect(reset).toHaveBeenCalledOnce();
  });
  it("renders the not found route", () => {
    render(<NotFound />);
    expect(screen.getByText(/見つかりません/)).toBeTruthy();
  });
  it("enables bookmark analysis at the minimum count", () => {
    render(<AnalyzeButton favoriteCount={3} minFavorites={3} lastAnalyzedAt={null} />);
    expect(screen.getByRole("button", { name: "傾向を分析" }).hasAttribute("disabled")).toBe(false);
  });
  it("renders the root document shell", () => {
    const markup = renderToStaticMarkup(
      <RootLayout>
        <p>content</p>
      </RootLayout>,
    );
    expect(markup).toContain('<html lang="ja"');
    expect(markup).toContain("<p>content</p>");
  });
});
