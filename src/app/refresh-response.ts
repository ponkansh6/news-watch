export interface FetchResultItem {
  fetched: number;
  saved?: number;
  errors: string[];
  scoringErrors?: string[];
}

export interface FetchProgress {
  stage: "fetching" | "selecting" | "scoring" | "cleanup" | "complete";
  completed: number;
  total: number;
  failed: number;
}

export type AggregateJobStatus =
  | "enqueue_unknown"
  | "queued"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "needs_reconciliation";

export interface AggregateJobSource {
  sourceId: string;
  status: "pending" | "executing" | "saved" | "invalidated" | "failed" | "unknown";
  resultCount: number | null;
  errorCode: string | null;
  cacheInvalidatedAt: string | null;
}

export interface AggregateArticleProgress {
  candidateTotal: number;
  savedCount: number;
  failedCount: number;
  collectionComplete: boolean;
}

export interface AggregateJob {
  jobId: string;
  status: AggregateJobStatus;
  revision: number;
  currentSourceId: string | null;
  errorCode: string | null;
  sources: AggregateJobSource[];
  articleProgress?: AggregateArticleProgress;
}

export function readAggregateArticleProgress(value: unknown): AggregateArticleProgress | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const progress = value as Record<string, unknown>;
  const isCount = (count: unknown): count is number =>
    typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
  if (
    !isCount(progress.candidateTotal) ||
    !isCount(progress.savedCount) ||
    !isCount(progress.failedCount) ||
    typeof progress.collectionComplete !== "boolean"
  )
    return undefined;
  return {
    candidateTotal: progress.candidateTotal,
    savedCount: progress.savedCount,
    failedCount: progress.failedCount,
    collectionComplete: progress.collectionComplete,
  };
}

export function isAggregateJob(value: unknown): value is AggregateJob {
  if (typeof value !== "object" || value === null) return false;
  const job = value as Record<string, unknown>;
  return (
    typeof job.jobId === "string" &&
    typeof job.revision === "number" &&
    [
      "enqueue_unknown",
      "queued",
      "running",
      "completed",
      "partial",
      "failed",
      "needs_reconciliation",
    ].includes(String(job.status)) &&
    Array.isArray(job.sources) &&
    job.sources.every((source) => {
      if (typeof source !== "object" || source === null) return false;
      const item = source as Record<string, unknown>;
      return (
        typeof item.sourceId === "string" &&
        ["pending", "executing", "saved", "invalidated", "failed", "unknown"].includes(
          String(item.status),
        )
      );
    })
  );
}

export function isProgressEvent(value: unknown): value is {
  type: "progress";
  stage: FetchProgress["stage"];
  scoring: Omit<FetchProgress, "stage">;
} {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  const scoring = event.scoring;
  if (typeof scoring !== "object" || scoring === null) return false;
  const counts = scoring as Record<string, unknown>;
  return (
    event.type === "progress" &&
    ["fetching", "selecting", "scoring", "cleanup", "complete"].includes(String(event.stage)) &&
    Number.isFinite(counts.completed) &&
    Number.isFinite(counts.total) &&
    Number.isFinite(counts.failed)
  );
}

function isFetchResultItem(value: unknown): value is FetchResultItem {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.fetched === "number" &&
    Number.isFinite(item.fetched) &&
    (item.saved === undefined || (typeof item.saved === "number" && Number.isFinite(item.saved))) &&
    Array.isArray(item.errors) &&
    item.errors.every((error) => typeof error === "string") &&
    (item.scoringErrors === undefined ||
      (Array.isArray(item.scoringErrors) &&
        item.scoringErrors.every((error) => typeof error === "string")))
  );
}

export function isFetchResponse(value: unknown): value is { ok: true; results: FetchResultItem[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return body.ok === true && Array.isArray(body.results) && body.results.every(isFetchResultItem);
}

export function isActiveAggregateJob(job: AggregateJob): boolean {
  return isActiveAggregateStatus(job.status);
}

export function isActiveAggregateStatus(status: AggregateJob["status"]): boolean {
  return !["completed", "partial", "failed", "needs_reconciliation"].includes(status);
}

export function holdsAggregateSlot(job: AggregateJob): boolean {
  return isActiveAggregateJob(job) || job.status === "needs_reconciliation";
}
