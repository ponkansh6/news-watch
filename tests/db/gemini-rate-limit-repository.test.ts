import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  beginGeminiAttempt,
  claimGeminiAttempt,
  completeGeminiAttempt,
  getGeminiRateWindow,
  getGeminiRateOwnerStatus,
  releaseFencedGeminiOwner,
} from "@/lib/db/repository/gemini-rate-limit-repository";
import { geminiRequestAttempts, geminiRequestSlot } from "@/lib/db/schema";

beforeEach(async () => {
  await db.delete(geminiRequestAttempts);
  await db.delete(geminiRequestSlot);
});

afterEach(async () => {
  await db.delete(geminiRequestAttempts);
  await db.delete(geminiRequestSlot);
});

describe("Gemini rate-limit repository", () => {
  test("returns no recovery metadata and an empty window when nothing is stored", async () => {
    expect(await getGeminiRateOwnerStatus()).toBeNull();
    expect(await getGeminiRateWindow()).toEqual({ recentAttempts: 0, retryAfterMs: 0 });
  });

  test("treats a missing aggregate row as an empty rate window", async () => {
    const execute = vi.spyOn(db.$client, "execute").mockResolvedValue({ rows: [] } as never);
    try {
      await expect(getGeminiRateWindow()).resolves.toEqual({ recentAttempts: 0, retryAfterMs: 0 });
    } finally {
      execute.mockRestore();
    }
  });

  test("uses a full-window retry when a saturated query has no oldest attempt timestamp", async () => {
    const batch = vi.spyOn(db.$client, "batch").mockImplementation((async (
      rawStatements: unknown,
    ) => {
      const statements = rawStatements as Array<{ args: unknown[] }>;
      const claim = statements[4]!;
      const results: Array<{ rows: Array<Record<string, unknown>>; rowsAffected: number }> =
        Array.from({ length: 7 }, () => ({ rows: [], rowsAffected: 0 }));
      results[6] = {
        rows: [
          {
            owner_id: claim.args[0],
            owner_token_hash: claim.args[1],
            lease_kind: "unknown",
            deployment_id: null,
            recovery_after: null,
            recovery_julian: null,
            now_julian: 2_460_000,
            recent_count: 15,
            oldest_julian: null,
            latest_julian: null,
            unbounded_inflight: 0,
          },
        ],
        rowsAffected: 0,
      };
      return results as never;
    }) as never);
    const execute = vi
      .spyOn(db.$client, "execute")
      .mockResolvedValue({ rows: [], rowsAffected: 1 } as never);
    try {
      await expect(claimGeminiAttempt()).resolves.toMatchObject({
        kind: "rate-limited",
        retryAfterMs: 60_000,
      });
    } finally {
      batch.mockRestore();
      execute.mockRestore();
    }
  });

  test("serializes admission while allowing overlapping attempts after each cadence slot", async () => {
    const evidence = { kind: "workflow-step-300-v1" as const, deploymentId: "test-deployment" };
    const claims = await Promise.all(
      Array.from({ length: 16 }, () => claimGeminiAttempt(evidence)),
    );
    const admitted = claims.filter((claim) => claim.kind === "claimed");
    expect(admitted).toHaveLength(1);

    const owner = admitted[0]!.owner;
    expect(await claimGeminiAttempt(evidence)).toMatchObject({ kind: "busy" });
    const attemptId = await beginGeminiAttempt(owner);
    await db.$client.execute({
      sql: `UPDATE gemini_request_attempts SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 seconds') WHERE id = ?`,
      args: [attemptId],
    });
    expect(
      await completeGeminiAttempt({ ...owner, ownerToken: "wrong-token" }, attemptId, "succeeded"),
    ).toBe(false);
    const nextClaim = await claimGeminiAttempt(evidence);
    expect(nextClaim.kind).toBe("claimed");
    if (nextClaim.kind !== "claimed") throw new Error("expected next cadence admission");
    const nextAttemptId = await beginGeminiAttempt(nextClaim.owner);
    expect(await completeGeminiAttempt(owner, attemptId, "succeeded")).toBe(true);
    expect(await completeGeminiAttempt(nextClaim.owner, nextAttemptId, "failed")).toBe(true);
  });

  test("enforces the five-second cadence from durable start timestamps", async () => {
    const evidence = { kind: "workflow-step-300-v1" as const, deploymentId: "test-deployment" };
    const claim = await claimGeminiAttempt(evidence);
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected an admitted attempt");
    await beginGeminiAttempt(claim.owner);

    const next = await claimGeminiAttempt(evidence);
    expect(next.kind).toBe("rate-limited");
    if (next.kind === "rate-limited") {
      expect(next.retryAfterMs).toBeGreaterThan(0);
      expect(next.retryAfterMs).toBeLessThanOrEqual(5_000);
    }
  });

  test("counts failed attempts and rejects the sixteenth completion in a rolling window", async () => {
    for (let index = 0; index < 15; index++) {
      const claim = await claimGeminiAttempt();
      expect(claim.kind).toBe("claimed");
      if (claim.kind !== "claimed") throw new Error("expected an admitted attempt");
      const attemptId = await beginGeminiAttempt(claim.owner);
      expect(
        await completeGeminiAttempt(claim.owner, attemptId, index === 0 ? "failed" : "succeeded"),
      ).toBe(true);
      await db.$client.execute({
        sql: `UPDATE gemini_request_attempts SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${6 + index} seconds') WHERE id = ?`,
        args: [attemptId],
      });
    }

    const next = await claimGeminiAttempt();
    expect(next.kind).toBe("rate-limited");
    if (next.kind === "rate-limited") expect(next.retryAfterMs).toBeGreaterThan(0);
    expect(await getGeminiRateWindow()).toMatchObject({ recentAttempts: 15 });
  });

  test("fenced recovery records an ambiguous in-flight attempt before releasing", async () => {
    const claim = await claimGeminiAttempt();
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected an admitted attempt");
    const attemptId = await beginGeminiAttempt(claim.owner);

    expect(await releaseFencedGeminiOwner(claim.owner.ownerId, attemptId)).toBe(true);
    const [attempt] = await db
      .select()
      .from(geminiRequestAttempts)
      .where(eq(geminiRequestAttempts.id, attemptId));
    expect(attempt).toMatchObject({ outcome: "ambiguous" });
    expect(attempt?.completedAt).toBeTruthy();
    await db.$client.execute({
      sql: `UPDATE gemini_request_attempts SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 seconds') WHERE id = ?`,
      args: [attemptId],
    });
    expect((await claimGeminiAttempt()).kind).toBe("claimed");
  });

  test("reports stranded owner metadata without exposing token material", async () => {
    const claim = await claimGeminiAttempt();
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected an admitted attempt");
    const attemptId = await beginGeminiAttempt(claim.owner);

    const status = await getGeminiRateOwnerStatus();
    expect(status).toEqual({
      ownerId: claim.owner.ownerId,
      acquiredAt: expect.any(String),
      attempt: {
        id: attemptId,
        startedAt: expect.any(String),
        outcome: "started",
      },
    });
    expect(JSON.stringify(status)).not.toContain(claim.owner.ownerToken);
  });

  test("reports a slot owner before an attempt starts and releases an unstarted fenced owner", async () => {
    const claim = await claimGeminiAttempt();
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected an admitted attempt");

    await expect(getGeminiRateOwnerStatus()).resolves.toEqual({
      ownerId: claim.owner.ownerId,
      acquiredAt: expect.any(String),
      attempt: null,
    });
    await expect(releaseFencedGeminiOwner(claim.owner.ownerId)).resolves.toBe(true);
    const [slot] = await db.select().from(geminiRequestSlot);
    expect(slot?.ownerId).toBeNull();
  });

  test("does not automatically recover an owner without a deployment lease", async () => {
    const claim = await claimGeminiAttempt();
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected an admitted attempt");

    await db.update(geminiRequestSlot).set({ acquiredAt: "2000-01-01T00:00:00.000Z" });

    const next = await claimGeminiAttempt();
    expect(next).toEqual({ kind: "busy", recoverable: false });
    const [slot] = await db.select().from(geminiRequestSlot);
    expect(slot?.ownerId).toBe(claim.owner.ownerId);
  });

  test("recovers an expired pinned attempt and counts its send as ambiguous", async () => {
    const first = await claimGeminiAttempt({
      kind: "workflow-step-300-v1",
      deploymentId: "commit-a",
    });
    expect(first.kind).toBe("claimed");
    if (first.kind !== "claimed") throw new Error("expected an admitted attempt");
    const attemptId = await beginGeminiAttempt(first.owner);

    const lease = await db.$client.execute({
      sql: `SELECT (julianday(recovery_after) - julianday(started_at)) * 86400 AS lease_seconds
            FROM gemini_request_attempts WHERE id = ?`,
      args: [attemptId],
    });
    const leaseSeconds = Number(lease.rows[0]?.lease_seconds);
    expect(leaseSeconds).toBeGreaterThan(359.98);
    expect(leaseSeconds).toBeLessThan(360.02);

    // Move the deadline relative to SQLite's own clock to exercise both sides
    // of the fence without sleeping or depending on the test process clock.
    await db.$client.execute({
      sql: `UPDATE gemini_request_attempts SET recovery_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+2 seconds'),
              started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 seconds') WHERE id = ?`,
      args: [attemptId],
    });

    await db.$client.execute({
      sql: `UPDATE gemini_request_attempts SET recovery_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
      args: [attemptId],
    });
    const replacements = await Promise.all(Array.from({ length: 16 }, () => claimGeminiAttempt()));
    expect(replacements.filter((claim) => claim.kind === "claimed")).toHaveLength(1);
    expect(replacements.filter((claim) => claim.kind === "busy")).toHaveLength(15);
    const [attempt] = await db
      .select()
      .from(geminiRequestAttempts)
      .where(eq(geminiRequestAttempts.id, attemptId));
    expect(attempt).toMatchObject({ outcome: "ambiguous" });
    expect(attempt?.completedAt).toBeTruthy();
    expect(await getGeminiRateWindow()).toMatchObject({ recentAttempts: 1 });
  });

  test("backfills a legacy in-flight attempt from its slot and recovers it safely", async () => {
    const claim = await claimGeminiAttempt({
      kind: "workflow-step-300-v1",
      deploymentId: "old-deployment",
    });
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected an admitted attempt");

    await db.$client.execute({
      sql: `INSERT INTO gemini_request_attempts (id, owner_id, started_at, outcome)
            VALUES ('legacy-attempt', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 seconds'), 'started')`,
      args: [claim.owner.ownerId],
    });
    await db.$client.execute({
      sql: `UPDATE gemini_request_slot
            SET recovery_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 1`,
      args: [],
    });

    const replacement = await claimGeminiAttempt();
    expect(replacement.kind).toBe("claimed");
    const [legacy] = await db
      .select()
      .from(geminiRequestAttempts)
      .where(eq(geminiRequestAttempts.id, "legacy-attempt"));
    expect(legacy).toMatchObject({
      outcome: "ambiguous",
      ownerTokenHash: expect.any(String),
      leaseKind: "workflow-step-300-v1",
      deploymentId: "old-deployment",
    });
  });

  test("recovers one expired in-flight request without releasing another", async () => {
    const evidence = { kind: "workflow-step-300-v1" as const, deploymentId: "test-deployment" };
    const first = await claimGeminiAttempt(evidence);
    expect(first.kind).toBe("claimed");
    if (first.kind !== "claimed") throw new Error("expected first admission");
    const firstId = await beginGeminiAttempt(first.owner);
    await db.$client.execute({
      sql: `UPDATE gemini_request_attempts
            SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 seconds') WHERE id = ?`,
      args: [firstId],
    });

    const second = await claimGeminiAttempt(evidence);
    expect(second.kind).toBe("claimed");
    if (second.kind !== "claimed") throw new Error("expected second admission");
    const secondId = await beginGeminiAttempt(second.owner);
    await db.$client.execute({
      sql: `UPDATE gemini_request_attempts
            SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 seconds'),
                recovery_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+60 seconds')
            WHERE id = ?`,
      args: [secondId],
    });
    await db.$client.execute({
      sql: `UPDATE gemini_request_attempts
            SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-12 seconds'),
                recovery_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE id = ?`,
      args: [firstId],
    });

    const third = await claimGeminiAttempt(evidence);
    expect(third.kind).toBe("claimed");
    const [firstAttempt] = await db
      .select()
      .from(geminiRequestAttempts)
      .where(eq(geminiRequestAttempts.id, firstId));
    const [secondAttempt] = await db
      .select()
      .from(geminiRequestAttempts)
      .where(eq(geminiRequestAttempts.id, secondId));
    expect(firstAttempt?.outcome).toBe("ambiguous");
    expect(secondAttempt?.outcome).toBe("started");
  });

  test("uses the 120-second fence only for an explicitly identified request lease", async () => {
    const claim = await claimGeminiAttempt({ kind: "request-60-v1", deploymentId: "deployment-a" });
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected an admitted attempt");
    const attemptId = await beginGeminiAttempt(claim.owner);

    const lease = await db.$client.execute({
      sql: `SELECT (julianday(recovery_after) - julianday(started_at)) * 86400 AS lease_seconds
            FROM gemini_request_attempts WHERE id = ?`,
      args: [attemptId],
    });
    const leaseSeconds = Number(lease.rows[0]?.lease_seconds);
    expect(leaseSeconds).toBeGreaterThan(119.98);
    expect(leaseSeconds).toBeLessThan(120.02);

    expect((await claimGeminiAttempt()).kind).toBe("rate-limited");
  });

  test("releases a new slot when an unbounded in-flight attempt still exists", async () => {
    const first = await claimGeminiAttempt();
    expect(first.kind).toBe("claimed");
    if (first.kind !== "claimed") throw new Error("expected first admission");
    await beginGeminiAttempt(first.owner);

    const next = await claimGeminiAttempt();
    expect(next).toEqual({ kind: "busy", recoverable: false });
    const [slot] = await db.select().from(geminiRequestSlot);
    expect(slot?.ownerId).toBeNull();
  });

  test("fails closed if an unbounded in-flight attempt prevents releasing the slot", async () => {
    const first = await claimGeminiAttempt();
    expect(first.kind).toBe("claimed");
    if (first.kind !== "claimed") throw new Error("expected first admission");
    await beginGeminiAttempt(first.owner);

    const execute = vi.spyOn(db.$client, "execute").mockResolvedValue({
      rows: [],
      rowsAffected: 0,
    } as never);
    try {
      await expect(claimGeminiAttempt()).rejects.toThrow("failed_to_release_unbounded_gemini_slot");
    } finally {
      execute.mockRestore();
    }
  });

  test("fails closed if a rate-limited claim cannot release its slot", async () => {
    const first = await claimGeminiAttempt();
    expect(first.kind).toBe("claimed");
    if (first.kind !== "claimed") throw new Error("expected first admission");
    const attemptId = await beginGeminiAttempt(first.owner);
    await completeGeminiAttempt(first.owner, attemptId, "succeeded");

    const execute = vi.spyOn(db.$client, "execute").mockResolvedValue({
      rows: [],
      rowsAffected: 0,
    } as never);
    try {
      await expect(claimGeminiAttempt()).rejects.toThrow(
        "failed_to_release_rate_limited_gemini_slot",
      );
    } finally {
      execute.mockRestore();
    }
  });

  test("rejects starting an attempt after its slot ownership has changed", async () => {
    await expect(
      beginGeminiAttempt(
        { ownerId: "stale-owner", ownerToken: "stale-token" },
        "00000000-0000-4000-8000-000000000001",
      ),
    ).rejects.toThrow("gemini_attempt_owner_not_held");
  });
});
