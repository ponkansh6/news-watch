import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertCoverageClassification,
  COVERAGE_CLASSIFICATION,
  getClassificationErrors,
  validateCoverageSummary,
} from "../scripts/coverage-policy.mjs";

function makeCoverageReport(highCovered = 10, highTotal = 10, lowCovered = 3, lowTotal = 4) {
  return Object.fromEntries([
    ...COVERAGE_CLASSIFICATION.high.map((file, index) => [
      file,
      { statements: { covered: index === 0 ? highCovered : highTotal, total: highTotal } },
    ]),
    ...COVERAGE_CLASSIFICATION.low.map((file) => [
      file,
      { statements: { covered: lowCovered, total: lowTotal } },
    ]),
  ]);
}

describe("coverage source classification", () => {
  let root: string;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function createClassifiedSources() {
    root = mkdtempSync(join(tmpdir(), "coverage-policy-"));
    for (const file of [...COVERAGE_CLASSIFICATION.high, ...COVERAGE_CLASSIFICATION.low]) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "export {};\n");
    }
    mkdirSync(join(root, "src"), { recursive: true });
  }

  it("accepts a complete classification and permits non-source assets", () => {
    createClassifiedSources();
    writeFileSync(join(root, "src", "logo.svg"), "<svg />");
    const generatedWorkflow = join(root, "src", "app", ".well-known", "workflow", "generated.ts");
    mkdirSync(dirname(generatedWorkflow), { recursive: true });
    writeFileSync(generatedWorkflow, "export {};\n");
    writeFileSync(join(root, "src", "ignored.d.ts"), "export {};\n");
    writeFileSync(join(root, "src", "ignored.d.mts"), "export {};\n");

    expect(getClassificationErrors(root)).toEqual([]);
  });

  it("rejects new TypeScript files inside an already classified directory", () => {
    createClassifiedSources();
    const newFile = join(root, "src", "app", "new-helper.tsx");
    mkdirSync(dirname(newFile), { recursive: true });
    writeFileSync(newFile, "export {};\n");

    expect(getClassificationErrors(root)).toContain("Unclassified source: src/app/new-helper.tsx");
    expect(() => assertCoverageClassification(root)).toThrow(
      /Unclassified source: src\/app\/new-helper\.tsx/,
    );
  });

  it("rejects stale manifest entries when a classified source is removed", () => {
    createClassifiedSources();
    const staleFile = COVERAGE_CLASSIFICATION.high[0];
    rmSync(join(root, staleFile));

    expect(getClassificationErrors(root)).toContain(`Stale classification: ${staleFile}`);
  });

  it("rejects a file classified as both high and low", () => {
    createClassifiedSources();
    const file = COVERAGE_CLASSIFICATION.high[0];
    COVERAGE_CLASSIFICATION.low.push(file);
    try {
      expect(getClassificationErrors(root)).toContain(`Duplicate classification: ${file}`);
    } finally {
      COVERAGE_CLASSIFICATION.low.pop();
    }
  });

  it("accepts exact high coverage and the low aggregate threshold", () => {
    expect(validateCoverageSummary(makeCoverageReport())).toEqual([]);
  });

  it("rejects one uncovered high statement even when its percentage rounds to 100", () => {
    expect(
      validateCoverageSummary(makeCoverageReport(99_999, 100_000)).some((error) =>
        error.includes("High importance coverage below 100%"),
      ),
    ).toBe(true);
  });

  it("rejects missing high-importance coverage", () => {
    const report = makeCoverageReport();
    const scoringFile = "src/lib/scoring.ts";
    delete report[scoringFile];

    expect(
      validateCoverageSummary(report).some(
        (error) => error === `High importance coverage is missing or empty: ${scoringFile}`,
      ),
    ).toBe(true);
  });

  it("rejects a low aggregate below 75%", () => {
    expect(
      validateCoverageSummary(makeCoverageReport(10, 10, 2, 4)).some((error) =>
        error.startsWith("Low importance aggregate coverage below 75%:"),
      ),
    ).toBe(true);
  });
});
