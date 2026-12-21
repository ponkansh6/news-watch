import { describe, expect, it } from "vitest";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import {
  favorites,
  notForMe,
  refreshJobSources,
  refreshJobCandidates,
  refreshJobBatches,
} from "@/lib/db/schema";

describe("database relation defaults", () => {
  it("cascades article-owned preference rows when an article is deleted", () => {
    for (const table of [favorites, notForMe]) {
      const foreignKey = getTableConfig(table).foreignKeys[0];
      expect(foreignKey?.onDelete).toBe("cascade");
      expect(foreignKey?.reference().foreignColumns).toHaveLength(1);
    }
  });

  it("cascades refresh source, candidate, and batch rows with their job", () => {
    for (const table of [refreshJobSources, refreshJobCandidates, refreshJobBatches]) {
      const foreignKey = getTableConfig(table).foreignKeys[0];
      expect(foreignKey?.onDelete).toBe("cascade");
      expect(foreignKey?.reference().foreignColumns).toHaveLength(1);
    }
  });
});
