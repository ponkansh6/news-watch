import { createHash } from "node:crypto";

export const ACTIVE_SLOT_ID = 1;
export const DEFAULT_BATCH_SIZE = 50;

export function nowIso(): string {
  return new Date().toISOString();
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function sanitizeErrorCode(value: string): string {
  const normalized = value.trim().toLowerCase();
  return /^[a-z0-9_-]{1,64}$/.test(normalized) ? normalized : "unknown_error";
}

export function isRetryableBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; cause?: unknown };
  if (candidate.code === "SQLITE_BUSY" || candidate.code === "SQLITE_LOCKED") return true;
  return candidate.cause !== error && isRetryableBusyError(candidate.cause);
}

export function isRetryableTransactionConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (String(error.code) === "SQLITE_BUSY" || String(error.code) === "SQLITE_LOCKED")
  );
}

export async function withRetryableWrite<T>(operation: () => Promise<T>, retries = 8): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isRetryableTransactionConflict(error) || attempt >= retries) throw error;
      const delay = Math.min(10 * 2 ** attempt, 250);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}
