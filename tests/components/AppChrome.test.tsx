// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { AppNav, AppNavMobile } from "@/components/layout/app-nav";
import { AppHeader } from "@/components/layout/app-header";
import { SourceFilter } from "@/components/news/source-filter";
import "@testing-library/jest-dom/vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/bookmarks" }));

describe("application navigation and filters", () => {
  it("marks the current route in desktop and mobile navigation", () => {
    const { rerender } = render(<AppNav />);
    expect(screen.getByRole("link", { name: /ブックマーク/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "ニュース" })).not.toHaveAttribute("aria-current");
    rerender(<AppNavMobile />);
    expect(screen.getByRole("link", { name: "ブックマーク" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("renders the header and source selector choices", () => {
    render(<AppHeader />);
    expect(screen.getByRole("banner")).toBeTruthy();
    render(<SourceFilter value="all" onSourceChange={vi.fn()} />);
    expect(screen.getByRole("combobox")).toBeTruthy();
  });
});
