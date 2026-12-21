import { defineConfig } from "vitest/config";
import path from "path";
import { fileURLToPath } from "node:url";
import {
  assertCoverageClassification,
  COVERAGE_CLASSIFICATION,
  HIGH_STATEMENT_THRESHOLD,
} from "./scripts/coverage-policy.mjs";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
try {
  assertCoverageClassification(projectRoot);
} catch (error) {
  console.error(
    `[coverage-classification] ${error instanceof Error ? error.message : String(error)}`,
    "\nAdd every source file to scripts/coverage-classification.json.",
  );
  throw error;
}
const highImportanceThresholds = COVERAGE_CLASSIFICATION.high.reduce(
  (thresholds, file) => {
    thresholds[file] = {
      statements: HIGH_STATEMENT_THRESHOLD,
    };
    return thresholds;
  },
  {} as Record<string, { statements: number }>,
);

export default defineConfig({
  test: {
    globals: true,
    include: ["tests/**/*.test.{ts,tsx}"],
    setupFiles: ["./tests/setup-env.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary", "json"],
      include: ["src/**/*"],
      exclude: [
        "src/**/*.d.ts",
        "src/**/*.d.[cm]ts",
        "src/lib/db/migrations/**",
        "src/lib/db/index.ts",
        "src/components/ui/**",
        "src/app/.well-known/workflow/**",
      ],
      thresholds: highImportanceThresholds,
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
