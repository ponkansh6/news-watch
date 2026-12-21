import { useState, useEffect, useRef, useCallback, type TransitionStartFunction } from "react";
import { useRouter } from "next/navigation";
import { useRefresh } from "./refresh-context";
import type { SourceSelection } from "@/lib/sources";
import {
  isAggregateJob,
  isFetchResponse,
  isProgressEvent,
  type FetchProgress,
  type FetchResultItem,
  type AggregateJob,
} from "./refresh-response";
import type { FetchResultData } from "@/components/news/fetch-result";
import { invalidateArticlesAfterFetch } from "./actions";
export function useSingleRefresh(
  selectedSource: SourceSelection,
  isRouteRefreshing: boolean,
  startTransition: TransitionStartFunction,
  joinJob: (job: AggregateJob) => void,
  setResults: (r: FetchResultData[] | null) => void,
  setFetchError: (s: string | null) => void,
) {
  const router = useRouter();
  const { setRefreshing } = useRefresh();
  const [apiInFlight, setApiInFlight] = useState(false);
  const [progress, setProgress] = useState<FetchProgress | null>(null);
  const [isAwaitingRouteRefresh, setIsAwaitingRouteRefresh] = useState(false);
  const awaitingRouteRefreshRef = useRef(false);
  // Safety timeout: force-clear refreshing after 30 seconds
  useEffect(() => {
    if (!isAwaitingRouteRefresh) return;
    const timer = setTimeout(() => {
      awaitingRouteRefreshRef.current = false;
      setFetchError("一覧の更新を確認できませんでした。ページを再読み込みしてください。");
      setRefreshing(false);
      setIsAwaitingRouteRefresh(false);
    }, 30_000);
    return () => clearTimeout(timer);
  }, [isAwaitingRouteRefresh, setRefreshing, setFetchError]);

  // router.refresh() is not awaitable, but its transition remains pending until
  // the refreshed Server Component payload has been received and committed.
  useEffect(() => {
    if (awaitingRouteRefreshRef.current && !isRouteRefreshing) {
      awaitingRouteRefreshRef.current = false;
      setIsAwaitingRouteRefresh(false);
      setRefreshing(false);
    }
  }, [isRouteRefreshing, setRefreshing]);

  const handleFetch = useCallback(async () => {
    if (selectedSource === "all") return;

    setApiInFlight(true);
    setRefreshing(true);
    setResults(null);
    setFetchError(null);
    setIsAwaitingRouteRefresh(false);
    setProgress({ stage: "fetching", completed: 0, total: 0, failed: 0 });

    try {
      const res = await fetch("/api/fetch-news", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
        body: JSON.stringify({ source: selectedSource }),
      });
      if (!res.ok) {
        if (res.status === 409) {
          const busy = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          if (typeof busy?.jobId === "string") {
            const statusResponse = await fetch(
              `/api/refresh-jobs/${encodeURIComponent(busy.jobId)}`,
            );
            const statusBody = (await statusResponse.json()) as { job?: unknown };
            if (statusResponse.ok && isAggregateJob(statusBody.job)) {
              joinJob(statusBody.job);
              setApiInFlight(false);
              return;
            }
          }
          setFetchError("別の更新処理が実行中です。完了後に再度お試しください。");
          setRefreshing(false);
          return;
        }
        setFetchError("ニュース取得に失敗しました");
        setRefreshing(false);
        return;
      }
      let data: unknown;
      let cacheInvalidationToken: string | null = null;
      let receivedProgressStream = false;
      if (res.headers.get("content-type")?.includes("application/x-ndjson")) {
        receivedProgressStream = true;
        if (!res.body) throw new Error("Missing progress stream");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        data = null;
        let streamError = false;
        const handleLine = (line: string) => {
          if (!line.trim()) return;
          const event: unknown = JSON.parse(line);
          if (isProgressEvent(event)) {
            setProgress({
              stage: event.stage,
              completed: event.scoring.completed,
              total: event.scoring.total,
              failed: event.scoring.failed,
            });
          } else if (typeof event === "object" && event !== null && "type" in event) {
            const terminal = event as Record<string, unknown>;
            if (terminal.type === "result") {
              data = terminal;
              cacheInvalidationToken =
                typeof terminal.cacheInvalidationToken === "string"
                  ? terminal.cacheInvalidationToken
                  : null;
            } else if (terminal.type === "error") streamError = true;
            else throw new Error("Invalid fetch progress event");
          } else {
            throw new Error("Invalid fetch progress event");
          }
        };
        while (true) {
          const { done, value } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) handleLine(line);
          if (done) break;
        }
        if (buffer.trim()) handleLine(buffer);

        if (streamError || data === null) {
          setFetchError("ニュース取得に失敗しました");
          setRefreshing(false);
          return;
        }
      } else {
        // Compatibility with servers still returning the legacy JSON response.
        data = await res.json();
      }

      if (res.ok && isFetchResponse(data)) {
        const totalFetched = data.results.reduce(
          (acc: number, r: FetchResultItem) => acc + r.fetched,
          0,
        );
        const totalSaved = data.results.reduce(
          (acc: number, r: FetchResultItem) => acc + (r.saved ?? 0),
          0,
        );
        if (!Number.isFinite(totalFetched) || !Number.isFinite(totalSaved)) {
          setFetchError("ニュース取得に失敗しました");
          setRefreshing(false);
          return;
        }

        const hasErrors = data.results.some((r: FetchResultItem) => r.errors.length > 0);
        const scoringErrors = data.results.flatMap((r: FetchResultItem) => r.scoringErrors ?? []);

        setResults([
          {
            keyword: "latest",
            fetched: totalFetched,
            scored: totalSaved,
            processed: totalFetched,
            errors: hasErrors ? ["一部の処理でエラーが発生しました"] : [],
            scoringErrors,
          },
        ]);

        if (receivedProgressStream) {
          try {
            if (!cacheInvalidationToken) throw new Error("Missing cache invalidation token");
            await invalidateArticlesAfterFetch(cacheInvalidationToken);
          } catch {
            setFetchError("一覧の更新を確認できませんでした。ページを再読み込みしてください。");
            setRefreshing(false);
            return;
          }
        }

        awaitingRouteRefreshRef.current = true;
        setIsAwaitingRouteRefresh(true);
        startTransition(() => {
          router.refresh();
        });
      } else {
        setFetchError("ニュース取得に失敗しました");
        setRefreshing(false);
      }
    } catch {
      setFetchError("通信エラーが発生しました");
      setRefreshing(false);
    } finally {
      setApiInFlight(false);
    }
  }, [router, selectedSource, setRefreshing, startTransition, joinJob, setResults, setFetchError]);

  return { apiInFlight, progress, handleFetch };
}
