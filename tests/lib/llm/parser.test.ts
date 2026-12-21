import { describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";

vi.mock("@/lib/llm/client", () => ({ backoffMs: () => 5 }));

import { parseWithRetry } from "@/lib/llm/parser";

describe("parseWithRetry", () => {
  it("returns null when the fetcher throws or returns no text", async () => {
    const schema = z.object({ value: z.string() });
    await expect(
      parseWithRetry(() => Promise.reject(new Error("offline")), schema, "test"),
    ).resolves.toBeNull();
    await expect(parseWithRetry(async () => null, schema, "test")).resolves.toBeNull();
    await expect(parseWithRetry(async () => "", schema, "test")).resolves.toBeNull();
  });

  it("retries malformed JSON and accepts the next valid response", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValueOnce("{").mockResolvedValueOnce('{"value":"ok"}');
    const result = parseWithRetry(fetcher, z.object({ value: z.string() }), "test", undefined, {
      maxRetries: 1,
    });
    await vi.advanceTimersByTimeAsync(5);
    await expect(result).resolves.toEqual({ value: "ok" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("retries transform and schema failures, then returns the validated value", async () => {
    vi.useFakeTimers();
    const transform = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("unexpected response shape");
      })
      .mockImplementation((value: unknown) => value);
    const fetcher = vi.fn().mockResolvedValue('{"value":"ok"}');
    const transformed = parseWithRetry(
      fetcher,
      z.object({ value: z.string() }),
      "test",
      transform,
      {
        maxRetries: 1,
      },
    );
    await vi.advanceTimersByTimeAsync(5);
    await expect(transformed).resolves.toEqual({ value: "ok" });
    expect(transform).toHaveBeenCalledTimes(2);

    const schemaFetcher = vi
      .fn()
      .mockResolvedValueOnce('{"value":1}')
      .mockResolvedValueOnce('{"value":"ok"}');
    const validated = parseWithRetry(
      schemaFetcher,
      z.object({ value: z.string() }),
      "test",
      undefined,
      {
        maxRetries: 1,
      },
    );
    await vi.advanceTimersByTimeAsync(5);
    await expect(validated).resolves.toEqual({ value: "ok" });
    expect(schemaFetcher).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("stops before fetching after the deadline and after retries are exhausted", async () => {
    const fetcher = vi.fn().mockResolvedValue("not-json");
    await expect(
      parseWithRetry(fetcher, z.string(), "test", undefined, { deadlineAt: Date.now() }),
    ).resolves.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(
      parseWithRetry(fetcher, z.string(), "test", undefined, { maxRetries: 0 }),
    ).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("does not wait for another parse attempt when the deadline is reached", async () => {
    vi.useFakeTimers();
    const deadlineAt = Date.now() + 1;
    const malformed = vi.fn(async () => {
      vi.setSystemTime(deadlineAt);
      return "not-json";
    });
    await expect(
      parseWithRetry(malformed, z.object({ value: z.string() }), "deadline", undefined, {
        deadlineAt,
        maxRetries: 2,
      }),
    ).resolves.toBeNull();
    expect(malformed).toHaveBeenCalledOnce();

    vi.setSystemTime(Date.now() - 1);
    const transform = vi.fn(() => {
      vi.setSystemTime(deadlineAt);
      throw new Error("invalid shape");
    });
    const validJson = vi.fn().mockResolvedValue('{"value":"ok"}');
    await expect(
      parseWithRetry(validJson, z.object({ value: z.string() }), "deadline", transform, {
        deadlineAt,
        maxRetries: 2,
      }),
    ).resolves.toBeNull();
    expect(transform).toHaveBeenCalledOnce();
    expect(validJson).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("returns null when transform or validation fails after the final attempt", async () => {
    await expect(
      parseWithRetry(
        async () => '{"value":"ok"}',
        z.object({ value: z.string() }),
        "final transform",
        () => {
          throw new Error("invalid shape");
        },
        { maxRetries: 0 },
      ),
    ).resolves.toBeNull();

    await expect(
      parseWithRetry(
        async () => '{"value":1}',
        z.object({ value: z.string() }),
        "final schema",
        undefined,
        {
          maxRetries: 0,
        },
      ),
    ).resolves.toBeNull();
  });

  it("does not retry a schema failure after the deadline", async () => {
    vi.useFakeTimers();
    const deadlineAt = Date.now() + 1;
    const fetcher = vi.fn(async () => {
      vi.setSystemTime(deadlineAt);
      return '{"value":1}';
    });

    await expect(
      parseWithRetry(fetcher, z.object({ value: z.string() }), "deadline", undefined, {
        deadlineAt,
        maxRetries: 2,
      }),
    ).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
