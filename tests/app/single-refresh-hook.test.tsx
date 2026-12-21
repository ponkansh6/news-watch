// @vitest-environment happy-dom
import { act, useTransition } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "../lib/test-utils";
import { RefreshProvider } from "@/app/refresh-context";
import { useSingleRefresh } from "@/app/use-single-refresh";

const { mockRouter } = vi.hoisted(() => ({ mockRouter: { refresh: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => mockRouter }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("single refresh hook guards", () => {
  it("does not start a single-source request for the aggregate selection", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    let handleFetch: (() => Promise<void>) | undefined;

    function Probe() {
      const [, startTransition] = useTransition();
      ({ handleFetch } = useSingleRefresh(
        "all",
        false,
        startTransition,
        vi.fn(),
        vi.fn(),
        vi.fn(),
      ));
      return null;
    }

    render(
      <RefreshProvider>
        <Probe />
      </RefreshProvider>,
    );

    await act(async () => handleFetch?.());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a missing NDJSON progress stream", async () => {
    const setFetchError = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(null, { headers: { "Content-Type": "application/x-ndjson" } }),
        ),
    );
    let handleFetch: (() => Promise<void>) | undefined;

    function Probe() {
      const [, startTransition] = useTransition();
      ({ handleFetch } = useSingleRefresh(
        "zenn",
        false,
        startTransition,
        vi.fn(),
        vi.fn(),
        setFetchError,
      ));
      return null;
    }

    render(
      <RefreshProvider>
        <Probe />
      </RefreshProvider>,
    );

    await act(async () => handleFetch?.());
    expect(setFetchError).toHaveBeenCalledWith("通信エラーが発生しました");
  });
});
