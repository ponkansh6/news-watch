"use client";

import { useState, useCallback, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { SourceFilter } from "@/components/news/source-filter";
import { FetchAction } from "@/components/news/fetch-action";
import { FetchResult, type FetchResultData } from "@/components/news/fetch-result";
import { useRefresh } from "./refresh-context";
import { isSourceSelection, SOURCES, type SourceSelection } from "@/lib/sources";
import {
  isActiveAggregateJob,
  holdsAggregateSlot,
  readAggregateArticleProgress,
  type AggregateJob,
} from "./refresh-response";
import { useSingleRefresh } from "./use-single-refresh";
import { useAggregateRefresh } from "./use-aggregate-refresh";
interface FetchButtonProps {
  selectedSource: SourceSelection;
  // eslint-disable-next-line @sbougerel/next-use-client-boundary/props-must-be-serializable
  onSourceChange: (source: SourceSelection) => Promise<void>;
}

export default function FetchButton({ selectedSource, onSourceChange }: FetchButtonProps) {
  const [results, setResults] = useState<FetchResultData[] | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const { isRefreshing } = useRefresh();
  const router = useRouter();
  const [isRouteRefreshing, startTransition] = useTransition();
  const clearResults = useCallback(() => {
    setResults(null);
    setFetchError(null);
  }, []);
  const { aggregateJob, aggregateLoading, aggregateError, handleAggregateFetch, joinJob } =
    useAggregateRefresh(selectedSource, clearResults, startTransition);
  const { apiInFlight, progress, handleFetch } = useSingleRefresh(
    selectedSource,
    isRouteRefreshing,
    startTransition,
    joinJob,
    setResults,
    setFetchError,
  );
  const handleSourceChangeWithRouter = async (newSource: string) => {
    if (!isSourceSelection(newSource)) return;
    await onSourceChange(newSource);
    const params = new URLSearchParams();
    params.set("source", newSource);
    router.push(`?${params.toString()}`, { scroll: false });
  };

  const sourceName = (sourceId: string) =>
    SOURCES.find((source) => source.id === sourceId)?.name ?? sourceId;
  const refreshStatusLabel = (job: AggregateJob) => {
    switch (job.status) {
      case "enqueue_unknown":
        return "開始状況を確認中...";
      case "queued":
        return "更新を準備中...";
      case "running":
        return "全ソースを最大2件ずつ並行して更新中...";
      case "completed":
        return "総合更新が完了しました";
      case "partial":
        return "一部のソースでエラーがありました";
      case "failed":
        return "総合更新に失敗しました";
      case "needs_reconciliation":
        return "更新状況を確認できません。自動再実行は行いません。管理者による確認が必要です。";
    }
  };
  const aggregateArticleProgress = aggregateJob
    ? readAggregateArticleProgress(aggregateJob.articleProgress)
    : undefined;
  const aggregateFinishedSources =
    aggregateJob?.sources.filter((source) => ["invalidated", "failed"].includes(source.status))
      .length ?? 0;
  const aggregateProgressPercent = aggregateJob?.sources.length
    ? Math.round((aggregateFinishedSources / aggregateJob.sources.length) * 100)
    : 0;
  const aggregateIsActive = aggregateJob !== null && isActiveAggregateJob(aggregateJob);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2 border-b border-border pb-3 sm:gap-3 sm:pb-4">
        <SourceFilter value={selectedSource} onSourceChange={handleSourceChangeWithRouter} />
        {selectedSource === "all" ? (
          <button
            type="button"
            onClick={() => void handleAggregateFetch()}
            disabled={
              aggregateLoading || (aggregateJob !== null && holdsAggregateSlot(aggregateJob))
            }
            aria-label={
              aggregateJob?.status === "needs_reconciliation"
                ? "更新状況の確認が必要です"
                : aggregateLoading
                  ? "総合更新を開始中..."
                  : "全ソースを一括更新"
            }
            className="group ml-auto inline-flex min-h-11 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {aggregateJob?.status === "needs_reconciliation" ? (
              <span>要確認</span>
            ) : aggregateLoading ||
              (aggregateJob !== null && isActiveAggregateJob(aggregateJob)) ? (
              <>
                <span
                  className="relative inline-flex h-4 w-4 items-center justify-center"
                  aria-hidden="true"
                >
                  <span className="absolute inset-0 rounded-full border-2 border-current/30" />
                  <span className="absolute inset-0 rounded-full border-2 border-current border-r-transparent motion-safe:animate-spin" />
                </span>
                <span>更新中...</span>
              </>
            ) : (
              <>
                <RefreshCw className="h-4 w-4 motion-safe:transition-transform motion-safe:duration-500 group-hover:motion-safe:rotate-180" />
                <span>全ソースを更新</span>
              </>
            )}
          </button>
        ) : aggregateJob?.status === "needs_reconciliation" ? (
          <span role="status" className="ml-auto max-w-xs text-right text-xs text-destructive">
            管理者の確認が終わるまで更新を停止しています
          </span>
        ) : (
          <FetchAction isLoading={apiInFlight} onFetch={handleFetch} className="ml-auto" />
        )}
      </div>

      {(aggregateJob || aggregateError) && (
        <section
          className="relative isolate space-y-3 overflow-hidden rounded-xl border border-border bg-card px-4 py-4 text-sm shadow-sm motion-safe:transition-[border-color,box-shadow] motion-safe:duration-500"
          aria-label="総合更新の進捗"
        >
          {aggregateIsActive && (
            <div
              aria-hidden="true"
              className="absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-muted"
            >
              <div className="h-full w-1/3 rounded-full bg-primary motion-safe:animate-[refresh-sweep_1.8s_ease-in-out_infinite]" />
            </div>
          )}
          {aggregateError ? (
            <p role="alert" className="text-destructive">
              {aggregateError}
            </p>
          ) : aggregateJob ? (
            <>
              <p
                role="status"
                aria-live="polite"
                className={
                  aggregateJob.status === "failed" ||
                  aggregateJob.status === "partial" ||
                  aggregateJob.status === "needs_reconciliation"
                    ? "text-destructive"
                    : "font-medium"
                }
              >
                {refreshStatusLabel(aggregateJob)}
              </p>
              {aggregateJob.sources.length > 0 && (
                <div className="space-y-1.5" aria-label="ソース更新の進捗">
                  <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                    <span>完了・失敗が確定したソース</span>
                    <span className="tabular-nums">
                      {aggregateFinishedSources} / {aggregateJob.sources.length}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="ソース更新の進捗"
                    aria-valuemin={0}
                    aria-valuemax={aggregateJob.sources.length}
                    aria-valuenow={aggregateFinishedSources}
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full rounded-full bg-primary motion-safe:transition-[width] motion-safe:duration-700 motion-safe:ease-out"
                      style={{ width: `${aggregateProgressPercent}%` }}
                    />
                  </div>
                </div>
              )}
              {aggregateArticleProgress && (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md bg-muted/50 px-3 py-2 text-xs sm:text-sm"
                >
                  <span className="font-medium text-foreground">
                    {aggregateArticleProgress.collectionComplete
                      ? `保存済み ${aggregateArticleProgress.savedCount} / 採点対象 ${aggregateArticleProgress.candidateTotal}件`
                      : `採点対象（収集中） ${aggregateArticleProgress.candidateTotal}件`}
                  </span>
                  {aggregateArticleProgress.failedCount > 0 && (
                    <span className="text-destructive">
                      失敗 {aggregateArticleProgress.failedCount}件
                    </span>
                  )}
                </div>
              )}
              <ul className="grid gap-1.5 text-xs text-muted-foreground sm:grid-cols-2 lg:grid-cols-3">
                {aggregateJob.sources.map((source) => {
                  const label =
                    source.status === "invalidated"
                      ? `完了 ${source.resultCount ?? 0}件`
                      : source.status === "saved"
                        ? source.resultCount === null
                          ? "採点対象数不明"
                          : `採点対象 ${source.resultCount}件`
                        : source.status === "executing"
                          ? "取得・採点中..."
                          : source.status === "failed"
                            ? "失敗"
                            : source.status === "unknown"
                              ? "要確認"
                              : "待機中";
                  const isExecuting = source.status === "executing" || source.status === "saved";
                  const isDone = source.status === "invalidated";
                  const isFailed = source.status === "failed";
                  const isUnknown = source.status === "unknown";
                  return (
                    <li
                      key={source.sourceId}
                      className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 motion-safe:transition-colors motion-safe:duration-300"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={`relative inline-flex h-2 w-2 shrink-0 rounded-full ${isExecuting ? "bg-primary" : isDone ? "bg-primary/55" : isFailed ? "bg-destructive" : "bg-muted-foreground/35"}`}
                          aria-hidden="true"
                        >
                          {isExecuting && (
                            <span className="absolute inset-0 rounded-full bg-primary motion-safe:animate-ping motion-reduce:hidden" />
                          )}
                        </span>
                        <span className="truncate">{sourceName(source.sourceId)}</span>
                      </span>
                      <span
                        className={`shrink-0 tabular-nums ${isFailed ? "text-destructive" : isExecuting || isUnknown ? "font-medium text-foreground" : ""}`}
                      >
                        {label}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
        </section>
      )}

      <FetchResult results={results} error={fetchError} />

      {isRefreshing && selectedSource !== "all" && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="inline-block h-3 w-3 animate-pulse rounded-full bg-muted-foreground" />
          {progress?.stage === "scoring"
            ? `採点中 ${progress.completed} / ${progress.total}（失敗 ${progress.failed}）`
            : progress?.stage === "selecting"
              ? "対象選定中..."
              : progress?.stage === "cleanup" || progress?.stage === "complete"
                ? "取得結果を整理中..."
                : "記事取得中..."}
        </div>
      )}
    </div>
  );
}
