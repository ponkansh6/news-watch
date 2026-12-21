import { afterEach, describe, expect, it, vi } from "vitest";
import { isNewsApiAuthorized } from "@/lib/news/api-auth";

describe("news API authorization", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("rejects Basic credentials that omit the username/password separator", () => {
    vi.stubEnv("CRON_SECRET", "");
    vi.stubEnv("ADMIN_BASIC_AUTH_USER", "admin");
    vi.stubEnv("ADMIN_BASIC_AUTH_PASSWORD", "password");
    const request = new Request("http://localhost/api/fetch-news", {
      headers: { authorization: `Basic ${Buffer.from("adminpassword").toString("base64")}` },
    });

    expect(isNewsApiAuthorized(request)).toBe(false);
  });

  it("rejects a Basic password whose byte length differs", () => {
    vi.stubEnv("CRON_SECRET", "");
    vi.stubEnv("ADMIN_BASIC_AUTH_USER", "admin");
    vi.stubEnv("ADMIN_BASIC_AUTH_PASSWORD", "password");
    const request = new Request("http://localhost/api/fetch-news", {
      headers: { authorization: `Basic ${Buffer.from("admin:pw").toString("base64")}` },
    });

    expect(isNewsApiAuthorized(request)).toBe(false);
  });

  it("rejects Basic credentials when decoding throws", () => {
    vi.stubEnv("CRON_SECRET", "");
    vi.stubEnv("ADMIN_BASIC_AUTH_USER", "admin");
    vi.stubEnv("ADMIN_BASIC_AUTH_PASSWORD", "password");
    const request = new Request("http://localhost/api/fetch-news", {
      headers: { authorization: "Basic YWRtaW46cGFzc3dvcmQ=" },
    });
    const from = vi.spyOn(Buffer, "from").mockImplementationOnce(() => {
      throw new Error("decode failed");
    });

    try {
      expect(isNewsApiAuthorized(request)).toBe(false);
    } finally {
      from.mockRestore();
    }
  });
});
