import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/news/registry", () => ({ SOURCE_IDS: [] }));

import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { startAggregateJob } from "@/lib/db/repository/refresh-job-repository";
import { refreshJobSlot, refreshJobs, refreshJobSources } from "@/lib/db/schema";

const createdJobs: string[] = [];

afterEach(async () => {
  if (createdJobs.length) {
    await db.delete(refreshJobs).where(eq(refreshJobs.id, createdJobs[0]!));
    createdJobs.length = 0;
  }
  await db.delete(refreshJobSlot).where(eq(refreshJobSlot.id, 1));
});

describe("refresh job repository with an empty registry", () => {
  it("stores a null current source when there is no first source", async () => {
    const result = await startAggregateJob();
    expect(result.kind).toBe("created");
    expect(result.job).toMatchObject({ sourceIds: "[]", currentSourceId: null });
    createdJobs.push(result.job!.id);
    await expect(
      db.select().from(refreshJobSources).where(eq(refreshJobSources.jobId, result.job!.id)),
    ).resolves.toEqual([]);
  });
});
