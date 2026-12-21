// @vitest-environment happy-dom
import { act, useTransition } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "../lib/test-utils";
import { RefreshProvider } from "@/app/refresh-context";
import { useAggregateRefresh } from "@/app/use-aggregate-refresh";

const { mockRouter } = vi.hoisted(() => ({ mockRouter: { refresh: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => mockRouter }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("aggregate refresh hook guards and polling", () => {
  it("schedules a follow-up poll while the returned job remains active", async () => {
    vi.useFakeTimers();
    let statusReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === "/api/refresh-jobs" && init?.method === "POST")
          return Response.json(
            { jobId: "poll-again", status: "running", revision: 1, sources: [] },
            { status: 202 },
          );
        if (input === "/api/refresh-jobs/poll-again") {
          statusReads++;
          return Response.json({
            job: {
              jobId: "poll-again",
              status: statusReads === 1 ? "running" : "completed",
              revision: statusReads,
              currentSourceId: null,
              errorCode: null,
              sources: [],
            },
          });
        }
        return Response.json({ job: null });
      }),
    );

    let refresh: ReturnType<typeof useAggregateRefresh> | undefined;
    function Probe() {
      const [, startTransition] = useTransition();
      refresh = useAggregateRefresh("all", vi.fn(), startTransition);
      return null;
    }

    const rendered = render(
      <RefreshProvider>
        <Probe />
      </RefreshProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await refresh!.handleAggregateFetch();
      await Promise.resolve();
    });
    expect(statusReads).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(statusReads).toBe(2);
    rendered.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("ignores a repeated start while the first request is still loading", async () => {
    let resolveStart: (response: Response) => void = () => {};
    const startPending = new Promise<Response>((resolve) => {
      resolveStart = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === "/api/refresh-jobs" && init?.method === "POST") return startPending;
      return Response.json({ job: null });
    });
    vi.stubGlobal("fetch", fetchMock);

    let refresh: ReturnType<typeof useAggregateRefresh> | undefined;
    function Probe() {
      const [, startTransition] = useTransition();
      refresh = useAggregateRefresh("all", vi.fn(), startTransition);
      return null;
    }

    const rendered = render(
      <RefreshProvider>
        <Probe />
      </RefreshProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    let firstStart: Promise<void> = Promise.resolve();
    act(() => {
      firstStart = refresh!.handleAggregateFetch();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(refresh?.aggregateLoading).toBe(true);
    await act(async () => {
      await refresh!.handleAggregateFetch();
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    resolveStart(Response.json({}, { status: 500 }));
    await act(async () => {
      await firstStart;
    });
    rendered.unmount();
    vi.unstubAllGlobals();
  });

  it("reports an invalid aggregate job returned by the start endpoint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST")
          return Response.json(
            { jobId: "invalid-job", status: "unexpected", revision: 1, sources: [] },
            { status: 202 },
          );
        return Response.json({ job: null });
      }),
    );

    let refresh: ReturnType<typeof useAggregateRefresh> | undefined;
    function Probe() {
      const [, startTransition] = useTransition();
      refresh = useAggregateRefresh("all", vi.fn(), startTransition);
      return null;
    }
    const rendered = render(
      <RefreshProvider>
        <Probe />
      </RefreshProvider>,
    );

    await act(async () => {
      await refresh!.handleAggregateFetch();
    });

    expect(refresh?.aggregateError).toBe(
      "一括更新を開始できませんでした。しばらくしてから再度お試しください。",
    );
    rendered.unmount();
  });

  it("reports a failed status response from the polling endpoint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === "/api/refresh-jobs/poll-error") return Response.json({}, { status: 503 });
        if (input === "/api/refresh-jobs" && init?.method === "POST")
          return Response.json(
            { jobId: "poll-error", status: "running", revision: 1, sources: [] },
            { status: 202 },
          );
        return Response.json({ job: null });
      }),
    );

    let refresh: ReturnType<typeof useAggregateRefresh> | undefined;
    function Probe() {
      const [, startTransition] = useTransition();
      refresh = useAggregateRefresh("all", vi.fn(), startTransition);
      return null;
    }
    const rendered = render(
      <RefreshProvider>
        <Probe />
      </RefreshProvider>,
    );

    await act(async () => {
      await refresh!.handleAggregateFetch();
    });
    await waitFor(() => {
      expect(refresh?.aggregateError).toBe(
        "更新状況を取得できません。しばらくしてから再読み込みしてください。",
      );
    });
    rendered.unmount();
  });
});
