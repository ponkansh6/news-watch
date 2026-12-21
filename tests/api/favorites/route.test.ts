import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/favorites/route";
import { getFavoriteIds } from "@/lib/db";

vi.mock("@/lib/db", () => ({ getFavoriteIds: vi.fn() }));

describe("GET /api/favorites", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the favorite IDs", async () => {
    vi.mocked(getFavoriteIds).mockResolvedValue([3, 8]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ids: [3, 8] });
  });

  it("returns 500 when loading favorite IDs fails", async () => {
    vi.mocked(getFavoriteIds).mockRejectedValue(new Error("database unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await GET();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal Server Error" });
    expect(error).toHaveBeenCalledWith("[api] favorites GET error:", expect.any(Error));
    error.mockRestore();
  });
});
