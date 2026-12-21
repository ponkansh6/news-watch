import { describe, expect, it } from "vitest";
import {
  isAggregateJob,
  isProgressEvent,
  isFetchResponse,
  readAggregateArticleProgress,
} from "@/app/refresh-response";

describe("refresh response validation", () => {
  it("validates fetch responses", () => {
    expect(isFetchResponse({ ok: true, results: [{ fetched: 1, errors: [] }] })).toBe(true);
    expect(isFetchResponse({ ok: false, results: [] })).toBe(false);
    expect(isFetchResponse(null)).toBe(false);
  });

  it("accepts and rejects article progress", () => {
    expect(
      readAggregateArticleProgress({
        candidateTotal: 0,
        savedCount: 0,
        failedCount: 0,
        collectionComplete: true,
      }),
    ).toMatchObject({ collectionComplete: true });
    expect(
      readAggregateArticleProgress({
        candidateTotal: -1,
        savedCount: 0,
        failedCount: 0,
        collectionComplete: true,
      }),
    ).toBeUndefined();
    expect(readAggregateArticleProgress(null)).toBeUndefined();
  });
  it("rejects malformed aggregate sources and progress values", () => {
    expect(isAggregateJob({ jobId: "j", status: "running", revision: 1, sources: [null] })).toBe(
      false,
    );
    expect(isAggregateJob(null)).toBe(false);
    expect(isProgressEvent({ type: "progress", stage: "fetching", scoring: null })).toBe(false);
    expect(isProgressEvent(undefined)).toBe(false);
    expect(
      isProgressEvent({
        type: "progress",
        stage: "invalid",
        scoring: { completed: 0, total: 0, failed: 0 },
      }),
    ).toBe(false);
  });
});
