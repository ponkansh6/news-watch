import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  formatBranchCoverage,
  summarizeArmLedger,
  validateBranchCoverageThresholds,
} from "../scripts/report-branch-priorities.mjs";

const classification = { high: ["src/example.ts"], low: [] };
type ReportSummary = {
  totals: Record<string, { total: number; covered: number; uncovered: unknown[]; arms: unknown[] }>;
  diagnostics: Array<{ issue: string; id?: string }>;
};

function makeArm(
  key: string | number,
  index: number,
  count: number,
  options: {
    line?: number | null;
    arm?: string;
    priority?: string;
    impact?: string;
    status?: string;
  } = {},
) {
  return {
    file: "src/example.ts",
    key,
    index,
    type: "if",
    source: { line: Object.hasOwn(options, "line") ? options.line : 8 },
    arm: options.arm ?? `arm-${key}-${index}`,
    priority: options.priority ?? "high",
    impact: options.impact ?? "fixture impact",
    status: options.status ?? "reviewed",
    count,
    covered: count > 0,
    runtime: { key: String(key), index },
  };
}

describe("branch arm reporting", () => {
  it("enforces high, medium, and low branch thresholds independently", () => {
    const totals = {
      high: { covered: 99, total: 100 },
      medium: { covered: 95, total: 100 },
      low: { covered: 75, total: 100 },
    };
    expect(validateBranchCoverageThresholds(totals).errors).toContain(
      "high branch coverage 99.00% is below 100%",
    );
    expect(
      validateBranchCoverageThresholds({
        high: { covered: 100, total: 100 },
        medium: { covered: 95, total: 100 },
        low: { covered: 75, total: 100 },
      }).errors,
    ).toEqual([]);
    expect(
      validateBranchCoverageThresholds({
        high: { covered: 100, total: 100 },
        medium: { covered: 949, total: 1000 },
        low: { covered: 75, total: 100 },
      }).errors,
    ).toContain("medium branch coverage 94.90% is below 95%");
    expect(
      validateBranchCoverageThresholds({
        high: { covered: 100, total: 100 },
        medium: { covered: 95, total: 100 },
        low: { covered: 749, total: 1000 },
      }).errors,
    ).toContain("low branch coverage 74.90% is below 75%");
  });

  it("validates the checked-in ledger as individually reviewed", () => {
    const ledger: {
      arms: Array<{
        id: string;
        file: string;
        key: string;
        index: number;
        runtime: { key: string; index: number };
        arm: string;
        status: string;
        priority: string;
        impact: string;
        evidence: string;
      }>;
    } = JSON.parse(
      readFileSync(new URL("../scripts/branch-arm-assessments.json", import.meta.url), "utf8"),
    );
    expect(ledger.arms.length).toBeGreaterThan(0);
    expect(ledger.arms.every((arm: { status: string }) => arm.status === "reviewed")).toBe(true);
    expect(
      ledger.arms.every((arm: { priority: string }) =>
        ["high", "medium", "low"].includes(arm.priority),
      ),
    ).toBe(true);
    expect(
      ledger.arms.every(
        (arm: { impact: string; evidence: string; arm: string }) =>
          arm.impact?.trim() && arm.evidence?.trim() && arm.arm?.trim(),
      ),
    ).toBe(true);
    expect(ledger.arms.every((arm: { id: string }) => arm.id.trim().length > 0)).toBe(true);
    expect(new Set(ledger.arms.map((arm: { id: string }) => arm.id)).size).toBe(ledger.arms.length);
    const runtimeIds = ledger.arms.map(
      (arm: { file: string; runtime: { key: string; index: number } }) =>
        `${arm.file}#${arm.runtime.key}.${arm.runtime.index}`,
    );
    expect(new Set(runtimeIds).size).toBe(ledger.arms.length);
  });

  it("keeps same-line arms distinct and counts coverage independently from priority", () => {
    const report = {
      "src/example.ts": {
        b: { 0: [1, 0], 1: [1] },
        branchMap: {
          0: {
            type: "if",
            loc: { start: { line: 8 }, end: { line: 8 } },
            locations: [
              { start: { line: 8 }, end: { line: 8 } },
              { start: { line: 8 }, end: { line: 8 } },
            ],
          },
          1: {
            type: "if",
            loc: { start: { line: 15 }, end: { line: 15 } },
            locations: [{}],
          },
        },
      },
    };
    const ledger = {
      arms: [
        makeArm(0, 0, 0, { priority: "high", line: 8 }),
        makeArm(0, 1, 1, { priority: "low", line: 8 }),
        makeArm(1, 0, 1, { priority: "medium", line: null }),
      ],
      diagnostics: [],
    };

    const result = summarizeArmLedger(report, ledger, classification) as ReportSummary;

    expect(result.totals.high).toMatchObject({ total: 1, covered: 1 });
    expect(result.totals.medium).toMatchObject({ total: 1, covered: 1 });
    expect(result.totals.low).toMatchObject({ total: 1, covered: 0 });
    expect(result.totals.low.uncovered[0]).toMatchObject({ key: 0, index: 1 });
    expect(result.totals.high.arms[0]).toMatchObject({ count: 1, covered: true });
    expect(result.totals.low.uncovered[0]).toMatchObject({ count: 0, covered: false });
    expect(result.diagnostics).toContainEqual({
      issue: "missing location",
      id: "src/example.ts#1.0",
    });
    expect(
      result.diagnostics.some((item: { issue: string }) => item.issue === "coverage state stale"),
    ).toBe(false);
  });

  it("reports duplicate and unreviewed ledger entries without trusting snapshot coverage", () => {
    const report = {
      "src/example.ts": {
        b: { 0: [1] },
        branchMap: {
          0: {
            type: "if",
            loc: { start: { line: 8 }, end: { line: 8 } },
            locations: [{ start: { line: 8 }, end: { line: 8 } }],
          },
        },
      },
    };
    const ledger = {
      arms: [makeArm(0, 0, 0, { status: "provisional" }), makeArm(0, 0, 0, { status: "stale" })],
      diagnostics: [],
    };

    const result = summarizeArmLedger(report, ledger, classification) as ReportSummary;

    expect(result.diagnostics.map((item: { issue: string }) => item.issue)).toEqual(
      expect.arrayContaining(["duplicate ledger arm", "provisional", "stale"]),
    );
    expect(result.totals.high).toMatchObject({ covered: 1, total: 1 });
  });

  it("shows uncovered arms by default and all arms when requested", () => {
    const totals = {
      high: {
        total: 2,
        covered: 1,
        uncovered: [makeArm(0, 1, 0, { arm: "implicit false" })],
        arms: [makeArm(0, 0, 1, { arm: "true" }), makeArm(0, 1, 0, { arm: "implicit false" })],
      },
      medium: { total: 0, covered: 0, uncovered: [], arms: [] },
      low: { total: 0, covered: 0, uncovered: [], arms: [] },
    };
    const result = { totals, statusCounts: { reviewed: 2 }, diagnostics: [] };

    expect(formatBranchCoverage(result)).toContain("implicit false");
    expect(formatBranchCoverage(result)).not.toContain("0.0 covered");
    const all = formatBranchCoverage(result, { all: true });
    expect(all).toContain("true");
    expect(all).toContain("implicit false");
  });
});
