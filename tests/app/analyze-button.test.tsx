// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "../lib/test-utils";
import AnalyzeButton from "@/app/bookmarks/analyze-button";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("bookmark analysis button", () => {
  it("shows the HTTP error when the response body is not JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));
    render(<AnalyzeButton favoriteCount={5} lastAnalyzedAt={null} />);

    fireEvent.click(screen.getByRole("button", { name: "傾向を分析" }));

    expect(await screen.findByText("分析に失敗しました (503)")).toBeTruthy();
  });

  it("shows a network error when the request rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    render(<AnalyzeButton favoriteCount={5} lastAnalyzedAt={null} />);

    fireEvent.click(screen.getByRole("button", { name: "傾向を分析" }));

    expect(await screen.findByText("ネットワークエラーが発生しました")).toBeTruthy();
  });
});
