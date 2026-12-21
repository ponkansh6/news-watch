import { useState, useEffect, useRef, useCallback, type TransitionStartFunction } from "react";
import { useRouter } from "next/navigation";
import { useRefresh } from "./refresh-context";
import type { SourceSelection } from "@/lib/sources";
import {
  isAggregateJob,
  isActiveAggregateJob,
  isActiveAggregateStatus,
  type AggregateJob,
} from "./refresh-response";
export function useAggregateRefresh(
  selectedSource: SourceSelection,
  clearResults: () => void,
  startTransition: TransitionStartFunction,
) {
  const router = useRouter();
  const { setRefreshing } = useRefresh();
  const [aggregateJob, setAggregateJob] = useState<AggregateJob | null>(null);
  const [aggregateLoading, setAggregateLoading] = useState(false);
  const [aggregateError, setAggregateError] = useState<string | null>(null);
  const previousInvalidationsRef = useRef<Map<string, string>>(new Map());
  // A mounted page can rejoin an active server job. Aborting these reads only
  // stops browser polling; it never cancels the durable Workflow.
  useEffect(() => {
    if (selectedSource !== "all") return;
    const controller = new AbortController();
    let active = true;
    void fetch("/api/refresh-jobs", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("status unavailable");
        return (await response.json()) as { job?: unknown };
      })
      .then((body) => {
        if (!active || !isAggregateJob(body.job)) return;
        setAggregateJob(body.job);
        setRefreshing(isActiveAggregateJob(body.job));
        if (body.job.sources.some((source) => source.cacheInvalidatedAt)) {
          startTransition(() => router.refresh());
        }
      })
      .catch(() => {
        // Status restoration is best-effort; an API outage does not start work.
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [router, selectedSource, setRefreshing, startTransition]);

  const aggregateJobId = aggregateJob?.jobId;
  const aggregateJobStatus = aggregateJob?.status;

  useEffect(() => {
    if (!aggregateJobId || !aggregateJobStatus || !isActiveAggregateStatus(aggregateJobStatus)) {
      if (aggregateJobId) setRefreshing(false);
      return;
    }

    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    let shouldContinuePolling = true;

    const poll = async () => {
      try {
        const response = await fetch(`/api/refresh-jobs/${encodeURIComponent(aggregateJobId)}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("status unavailable");
        const body = (await response.json()) as { job?: unknown };
        if (!active || !isAggregateJob(body.job)) return;

        const nextJob = body.job;
        const previous = previousInvalidationsRef.current;
        const hasNewInvalidation = nextJob.sources.some((source) => {
          const previousValue = previous.get(source.sourceId);
          return source.cacheInvalidatedAt !== null && source.cacheInvalidatedAt !== previousValue;
        });
        previousInvalidationsRef.current = new Map(
          nextJob.sources
            .filter((source) => source.cacheInvalidatedAt !== null)
            .map((source) => [source.sourceId, source.cacheInvalidatedAt as string]),
        );
        setAggregateJob(nextJob);

        shouldContinuePolling = isActiveAggregateJob(nextJob);
        if (hasNewInvalidation || !shouldContinuePolling) {
          startTransition(() => router.refresh());
        }
        if (!shouldContinuePolling) setRefreshing(false);
      } catch {
        if (active && shouldContinuePolling && !controller.signal.aborted) {
          setAggregateError("更新状況を取得できません。しばらくしてから再読み込みしてください。");
        }
      } finally {
        if (active && shouldContinuePolling && !controller.signal.aborted) {
          timer = setTimeout(() => void poll(), 2_000);
        }
      }
    };

    setRefreshing(true);
    void poll();
    return () => {
      active = false;
      controller.abort();
      if (timer) clearTimeout(timer);
      setRefreshing(false);
    };
  }, [aggregateJobId, aggregateJobStatus, router, setRefreshing, startTransition]);

  const handleAggregateFetch = useCallback(async () => {
    if (aggregateLoading || (aggregateJob && isActiveAggregateJob(aggregateJob))) return;
    setAggregateLoading(true);
    setAggregateError(null);
    clearResults();

    try {
      const response = await fetch("/api/refresh-jobs", { method: "POST" });
      const body = (await response.json()) as Record<string, unknown>;
      if (response.status === 409) {
        if (typeof body.jobId === "string") {
          const statusResponse = await fetch(`/api/refresh-jobs/${encodeURIComponent(body.jobId)}`);
          const statusBody = (await statusResponse.json()) as { job?: unknown };
          if (statusResponse.ok && isAggregateJob(statusBody.job)) {
            setAggregateJob(statusBody.job);
            setRefreshing(isActiveAggregateJob(statusBody.job));
            return;
          }
        }
        setAggregateError("個別ソースの更新が実行中です。完了後に再度お試しください。");
        return;
      }

      if (!response.ok || typeof body.jobId !== "string" || !Array.isArray(body.sources)) {
        throw new Error("invalid job response");
      }
      const jobCandidate = {
        jobId: body.jobId,
        status: body.status,
        revision: body.revision,
        currentSourceId: null,
        errorCode: null,
        sources: body.sources,
      };
      if (!isAggregateJob(jobCandidate)) throw new Error("invalid job response");
      previousInvalidationsRef.current.clear();
      setAggregateJob(jobCandidate);
      setRefreshing(true);
    } catch {
      setAggregateError("一括更新を開始できませんでした。しばらくしてから再度お試しください。");
    } finally {
      setAggregateLoading(false);
    }
  }, [aggregateJob, aggregateLoading, setRefreshing, clearResults]);

  const joinJob = useCallback(
    (job: AggregateJob) => {
      setAggregateError(null);
      setAggregateJob(job);
      setRefreshing(isActiveAggregateJob(job));
    },
    [setRefreshing],
  );
  return { aggregateJob, aggregateLoading, aggregateError, handleAggregateFetch, joinJob };
}
