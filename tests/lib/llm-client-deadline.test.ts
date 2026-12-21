import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { beginAttempt, claimAttempt, completeAttempt } = vi.hoisted(() => ({
  beginAttempt: vi.fn(),
  claimAttempt: vi.fn(),
  completeAttempt: vi.fn(),
}));

vi.mock("@/lib/db/repository/gemini-rate-limit-repository", () => ({
  beginGeminiAttempt: beginAttempt,
  claimGeminiAttempt: claimAttempt,
  completeGeminiAttempt: completeAttempt,
}));

import { callGemini } from "@/lib/llm/client";

describe("Gemini request deadline", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    claimAttempt.mockResolvedValue({
      kind: "claimed",
      owner: { ownerId: "owner", ownerToken: "token" },
    });
    beginAttempt.mockResolvedValue("attempt");
    completeAttempt.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  test("SDK timeout aborts the in-flight fetch", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    let requestSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Keep the overall request deadline long enough for the slot claim and
    // attempt bookkeeping; the SDK timeout is what should abort this fetch.
    await expect(callGemini("test prompt", 10, 50, 0, Date.now() + 5_000)).rejects.toThrow(
      "Gemini API error",
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(requestSignal?.aborted).toBe(true);
  });

  test("returns shared slot contention to a durable caller without sending", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    claimAttempt.mockResolvedValue({ kind: "rate-limited", retryAfterMs: 500 });

    await expect(
      callGemini("test prompt", 10, 1_000, 0, Date.now() + 5_000, { rateWaitMode: "throw" }),
    ).rejects.toMatchObject({
      name: "GeminiSlotWaitError",
      recoverable: true,
      retryAfterMs: 500,
      attemptsSent: 0,
    });
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(completeAttempt).not.toHaveBeenCalled();
  });

  test("rejects an unrecoverable shared owner without sending", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    claimAttempt.mockResolvedValue({ kind: "busy", recoverable: false });

    await expect(callGemini("test prompt", 10, 1_000, 0)).rejects.toThrow(
      "Gemini shared send slot has an unrecoverable owner",
    );
    expect(beginAttempt).not.toHaveBeenCalled();
  });

  test("stops waiting when its deadline expires before a slot is claimed", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");

    await expect(callGemini("test prompt", 10, 1_000, 0, Date.now() - 1)).rejects.toThrow(
      "Gemini request deadline exceeded while waiting for shared slot",
    );
    expect(claimAttempt).not.toHaveBeenCalled();
    expect(beginAttempt).not.toHaveBeenCalled();
  });

  test("stops waiting when a recoverable slot has no time left", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    claimAttempt.mockResolvedValue({ kind: "rate-limited", retryAfterMs: 0 });

    await expect(callGemini("test prompt", 10, 1_000, 0)).rejects.toThrow(
      "Gemini request deadline exceeded while waiting for shared slot",
    );
    expect(beginAttempt).not.toHaveBeenCalled();
  });

  test("records a failed attempt if the deadline expires immediately after claiming a slot", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    vi.useFakeTimers();
    const deadlineAt = Date.now() + 10;
    claimAttempt.mockImplementationOnce(async () => {
      vi.setSystemTime(deadlineAt + 1);
      return { kind: "claimed", owner: { ownerId: "owner", ownerToken: "token" } };
    });

    await expect(callGemini("test prompt", 10, 1_000, 0, deadlineAt)).rejects.toThrow(
      "Gemini request deadline exceeded",
    );
    expect(beginAttempt).toHaveBeenCalledOnce();
    expect(completeAttempt).toHaveBeenCalledWith(
      { ownerId: "owner", ownerToken: "token" },
      "attempt",
      "failed",
    );
    vi.useRealTimers();
  });

  test("reports an expired attempt that could not be released", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    vi.useFakeTimers();
    const deadlineAt = Date.now() + 10;
    claimAttempt.mockImplementationOnce(async () => {
      vi.setSystemTime(deadlineAt + 1);
      return { kind: "claimed", owner: { ownerId: "owner", ownerToken: "token" } };
    });
    completeAttempt.mockResolvedValueOnce(false);

    await expect(callGemini("test prompt", 10, 1_000, 0, deadlineAt)).rejects.toThrow(
      "failed_to_release_expired_gemini_attempt",
    );
    vi.useRealTimers();
  });

  test("fails closed when a network error cannot be recorded", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    completeAttempt.mockResolvedValueOnce(false);

    await expect(callGemini("test prompt", 10, 1_000, 0)).rejects.toThrow(
      "failed_to_record_gemini_attempt",
    );
    expect(completeAttempt).toHaveBeenCalledWith(
      { ownerId: "owner", ownerToken: "token" },
      "attempt",
      "failed",
    );
  });

  test("classifies HTTP 429 as a rate limit and persists the failed attempt", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    const rateLimitError = Object.assign(new Error("too many requests"), { status: 429 });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(rateLimitError));

    await expect(callGemini("test prompt", 10, 1_000, 0)).rejects.toThrow(
      "Gemini API error: too many requests (status: 429)",
    );
    expect(completeAttempt).toHaveBeenCalledWith(
      { ownerId: "owner", ownerToken: "token" },
      "attempt",
      "failed",
    );
  });

  test("preserves a transient HTTP status carried by a request error", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    const transientError = Object.assign(new Error("backend unavailable"), { status: 503 });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(transientError));

    await expect(callGemini("test prompt", 10, 1_000, 0)).rejects.toThrow(
      "Gemini API error: backend unavailable (status: 503)",
    );
    expect(completeAttempt).toHaveBeenCalledWith(
      { ownerId: "owner", ownerToken: "token" },
      "attempt",
      "failed",
    );
  });

  test("uses an empty-message fallback for SDK errors without a message field", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "test-api-key");
    vi.doMock("@google/genai", () => ({
      GoogleGenAI: class {
        models = { generateContent: vi.fn().mockRejectedValue({ status: 503 }) };
      },
    }));
    vi.resetModules();

    try {
      const { callGemini: isolatedCallGemini } = await import("@/lib/llm/client");
      await expect(isolatedCallGemini("test prompt", 10, 1_000, 0)).rejects.toThrow(
        "Gemini API error: undefined (status: 503)",
      );
      expect(completeAttempt).toHaveBeenCalledWith(
        { ownerId: "owner", ownerToken: "token" },
        "attempt",
        "failed",
      );
    } finally {
      vi.doUnmock("@google/genai");
      vi.resetModules();
    }
  });
});
