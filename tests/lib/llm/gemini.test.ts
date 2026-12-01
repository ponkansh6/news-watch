import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LLM_MODEL, scoreArticle, scoreArticles } from "../../../src/lib/llm";

// Mock @google/genai
const {
  mockGenerateContent,
  mockClaimGeminiAttempt,
  mockBeginGeminiAttempt,
  mockCompleteGeminiAttempt,
} = vi.hoisted(() => ({
  mockGenerateContent: vi.fn(),
  mockClaimGeminiAttempt: vi.fn(),
  mockBeginGeminiAttempt: vi.fn(),
  mockCompleteGeminiAttempt: vi.fn(),
}));

vi.mock("@/lib/db/repository/gemini-rate-limit-repository", () => ({
  claimGeminiAttempt: mockClaimGeminiAttempt,
  beginGeminiAttempt: mockBeginGeminiAttempt,
  completeGeminiAttempt: mockCompleteGeminiAttempt,
}));

vi.mock("@google/genai", () => {
  return {
    GoogleGenAI: class {
      models = {
        generateContent: async ({
          contents,
          config,
        }: {
          contents: string;
          config?: { httpOptions?: { timeout?: number } };
        }) => {
          const result = await mockGenerateContent(contents, config?.httpOptions);
          return { text: result.response.text() };
        },
      };
    },
  };
});

describe("gemini llm module", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockClaimGeminiAttempt.mockResolvedValue({
      kind: "claimed",
      owner: { ownerId: "test-owner", ownerToken: "test-token" },
    });
    mockBeginGeminiAttempt.mockImplementation(
      async (_owner, attemptIndex = 0) => `attempt-${attemptIndex}`,
    );
    mockCompleteGeminiAttempt.mockResolvedValue(true);
    process.env.GOOGLE_API_KEY = "test-api-key";
    vi.stubGlobal(
      "setTimeout",
      vi.fn((cb) => cb()),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exports the correct LLM_MODEL", () => {
    expect(LLM_MODEL).toBe("gemini-3.1-flash-lite");
  });

  describe("scoreArticle", () => {
    it("returns null if API key is missing", async () => {
      delete process.env.GOOGLE_API_KEY;
      const result = await scoreArticle({ title: "test", description: "test" });
      expect(result).toBeNull();
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    it("returns parsed response on success", async () => {
      mockGenerateContent.mockResolvedValue({
        response: {
          text: () =>
            JSON.stringify({
              summary: "test",
              usefulness: 5,
              ntt_relevance: 8,
              reason: "test",
            }),
        },
      });

      const result = await scoreArticle({ title: "test", description: "test" });
      expect(result).toEqual({
        summary: "test",
        usefulness: 5,
        ntt_relevance: 8,
        reason: "test",
      });
      expect(mockGenerateContent).toHaveBeenCalled();
    });

    it("returns null on API error", async () => {
      mockGenerateContent.mockRejectedValue(new Error("API Error"));
      const result = await scoreArticle({ title: "test", description: "test" });
      expect(result).toBeNull();
    });

    it("returns null on invalid JSON", async () => {
      mockGenerateContent.mockResolvedValue({
        response: {
          text: () => "invalid",
        },
      });
      const result = await scoreArticle({ title: "test", description: "test" });
      expect(result).toBeNull();
    });

    it("retries on 429 then succeeds", async () => {
      const okResponse = {
        response: {
          text: () =>
            JSON.stringify({
              summary: "test",
              usefulness: 5,
              ntt_relevance: 8,
              reason: "test",
            }),
        },
      };
      const rateLimitError = new Error("Rate limit exceeded");
      (rateLimitError as any).status = 429;

      mockGenerateContent.mockRejectedValueOnce(rateLimitError).mockResolvedValueOnce(okResponse);

      const result = await scoreArticle({ title: "test", description: "test" });
      expect(result).toEqual({
        summary: "test",
        usefulness: 5,
        ntt_relevance: 8,
        reason: "test",
      });
      expect(mockGenerateContent).toHaveBeenCalledTimes(2);
    });
  });

  describe("scoreArticles", () => {
    it("returns empty array for empty input", async () => {
      const result = await scoreArticles([]);
      expect(result).toEqual([]);
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    it("returns array of results on success", async () => {
      mockGenerateContent.mockResolvedValue({
        response: {
          text: () =>
            JSON.stringify([
              { summary: "s1", usefulness: 1, ntt_relevance: 5, reason: "r1" },
              { summary: "s2", usefulness: 2, ntt_relevance: 6, reason: "r2" },
            ]),
        },
      });

      const result = await scoreArticles([
        { title: "t1", description: "d1" },
        { title: "t2", description: "d2" },
      ]);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        summary: "s1",
        usefulness: 1,
        ntt_relevance: 5,
        reason: "r1",
      });
      expect(result[1]).toEqual({
        summary: "s2",
        usefulness: 2,
        ntt_relevance: 6,
        reason: "r2",
      });
    });

    it("pads with null if results are missing", async () => {
      mockGenerateContent.mockResolvedValue({
        response: {
          text: () =>
            JSON.stringify([{ summary: "s1", usefulness: 1, ntt_relevance: 5, reason: "r1" }]),
        },
      });

      const result = await scoreArticles([
        { title: "t1", description: "d1" },
        { title: "t2", description: "d2" },
      ]);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        summary: "s1",
        usefulness: 1,
        ntt_relevance: 5,
        reason: "r1",
      });
      expect(result[1]).toBeNull();
    });

    it("passes timeout to SDK", async () => {
      mockGenerateContent.mockResolvedValue({
        response: {
          text: () =>
            JSON.stringify({
              summary: "s1",
              usefulness: 1,
              ntt_relevance: 5,
              reason: "r1",
            }),
        },
      });

      await scoreArticle({ title: "t1", description: "d1" });

      expect(mockGenerateContent).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          timeout: 30_000,
          retryOptions: { attempts: 1 },
        }),
      );
    });

    it("passes batch timeout to SDK", async () => {
      mockGenerateContent.mockResolvedValue({
        response: {
          text: () =>
            JSON.stringify([{ summary: "s1", usefulness: 1, ntt_relevance: 5, reason: "r1" }]),
        },
      });

      await scoreArticles([
        { title: "t1", description: "d1" },
        { title: "t2", description: "d2" },
      ]);

      expect(mockGenerateContent).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          timeout: expect.any(Number),
          retryOptions: { attempts: 1 },
        }),
      );
      const timeout = mockGenerateContent.mock.calls[0]?.[1]?.timeout;
      expect(timeout).toBeGreaterThan(0);
      expect(timeout).toBeLessThanOrEqual(25_000);
    });

    it("falls back to individual scoring when batch returns empty array", async () => {
      mockGenerateContent
        .mockResolvedValueOnce({
          response: {
            text: () => JSON.stringify([]),
          },
        })
        .mockResolvedValueOnce({
          response: {
            text: () =>
              JSON.stringify({
                summary: "fallback1",
                usefulness: 6,
                ntt_relevance: 5,
                reason: "r1",
              }),
          },
        })
        .mockResolvedValueOnce({
          response: {
            text: () =>
              JSON.stringify({
                summary: "fallback2",
                usefulness: 7,
                ntt_relevance: 6,
                reason: "r2",
              }),
          },
        });

      const result = await scoreArticles([
        { title: "t1", description: "d1" },
        { title: "t2", description: "d2" },
      ]);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        summary: "fallback1",
        usefulness: 6,
        ntt_relevance: 5,
        reason: "r1",
      });
      expect(result[1]).toEqual({
        summary: "fallback2",
        usefulness: 7,
        ntt_relevance: 6,
        reason: "r2",
      });

      expect(mockGenerateContent).toHaveBeenCalledTimes(3);
    });

    it("falls back to individual scoring on invalid JSON from batch", async () => {
      mockGenerateContent
        .mockResolvedValueOnce({
          response: {
            text: () => "not json",
          },
        })
        .mockResolvedValueOnce({
          response: {
            text: () => "still not json",
          },
        })
        .mockResolvedValueOnce({
          response: {
            text: () => "still not json",
          },
        })
        .mockResolvedValueOnce({
          response: {
            text: () =>
              JSON.stringify({
                summary: "f1",
                usefulness: 5,
                ntt_relevance: 5,
                reason: "r1",
              }),
          },
        })
        .mockResolvedValueOnce({
          response: {
            text: () =>
              JSON.stringify({
                summary: "f2",
                usefulness: 6,
                ntt_relevance: 6,
                reason: "r2",
              }),
          },
        });

      const result = await scoreArticles([
        { title: "t1", description: "d1" },
        { title: "t2", description: "d2" },
      ]);

      expect(result).toHaveLength(2);
      expect(result[0]).not.toBeNull();
      expect(result[1]).not.toBeNull();

      expect(mockGenerateContent).toHaveBeenCalledTimes(5);
    });

    it("retries on transient 5xx error then succeeds", async () => {
      const okResponse = {
        response: {
          text: () =>
            JSON.stringify({
              summary: "test",
              usefulness: 5,
              ntt_relevance: 8,
              reason: "test",
            }),
        },
      };
      const transientError = new Error("503 Service unavailable");

      mockGenerateContent.mockRejectedValueOnce(transientError).mockResolvedValueOnce(okResponse);

      const result = await scoreArticle({ title: "test", description: "test" });
      expect(result).toEqual({
        summary: "test",
        usefulness: 5,
        ntt_relevance: 8,
        reason: "test",
      });
      expect(mockGenerateContent).toHaveBeenCalledTimes(2);
    });

    it("parses batch response with { results: [...] } structure", async () => {
      mockGenerateContent.mockResolvedValue({
        response: {
          text: () =>
            JSON.stringify({
              results: [{ summary: "r1", usefulness: 8, ntt_relevance: 9, reason: "why1" }],
            }),
        },
      });

      const result = await scoreArticles([{ title: "t1", description: "d1" }]);
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        summary: "r1",
        usefulness: 8,
        ntt_relevance: 9,
        reason: "why1",
      });
    });
  });
});
