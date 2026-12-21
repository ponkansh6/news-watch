// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { render, screen } from "../lib/test-utils";
import Loading from "@/app/loading";
import BookmarksLoading from "@/app/bookmarks/loading";

describe("route loading placeholders", () => {
  it("renders the article loading list", () => {
    render(<Loading />);

    expect(screen.getByRole("heading", { name: "News Watch" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "記事を読み込み中" }).getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(screen.getAllByRole("status")).toHaveLength(5);
  });

  it("renders bookmark skeleton rows while bookmarks load", () => {
    const { container } = render(<BookmarksLoading />);

    expect(screen.getByRole("heading", { name: "ブックマーク" })).toBeTruthy();
    expect(screen.getByText("読み込み中...")).toBeTruthy();
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
  });
});
