// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "../lib/test-utils";
import { RefreshProvider } from "@/app/refresh-context";

const { mockPush } = vi.hoisted(() => ({ mockPush: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: vi.fn() }),
}));
vi.mock("@/components/news/source-filter", () => ({
  SourceFilter: ({ onSourceChange }: { onSourceChange: (source: never) => Promise<void> }) => (
    <button type="button" onClick={() => void onSourceChange("unsupported" as never)}>
      invalid source
    </button>
  ),
}));

import FetchButton from "@/app/fetch-button";

describe("FetchButton source validation", () => {
  it("does not navigate or notify the parent for an unsupported source", () => {
    const onSourceChange = vi.fn().mockResolvedValue(undefined);
    render(
      <RefreshProvider>
        <FetchButton selectedSource="zenn" onSourceChange={onSourceChange} />
      </RefreshProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "invalid source" }));

    expect(onSourceChange).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });
});
