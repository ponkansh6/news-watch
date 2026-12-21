import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COVERAGE_CLASSIFICATION } from "./coverage-policy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const PRIORITIES = ["high", "medium", "low"];
const REVIEW_STATUSES = new Set(["reviewed", "unresolved", "provisional", "stale", "unreviewed"]);

function isInstrumentationExcluded(file) {
  return (
    file.endsWith(".d.ts") ||
    file.endsWith(".d.cts") ||
    file.endsWith(".d.mts") ||
    file.startsWith("src/lib/db/migrations/") ||
    file === "src/lib/db/index.ts" ||
    file.startsWith("src/components/ui/") ||
    file.startsWith("src/app/.well-known/workflow/")
  );
}

// Kept for callers that validate the former range manifest. The CLI reads the
// per-arm ledger below and does not use this format.
export function validateBranchPriorities(classification, priorities) {
  const errors = [];
  const high = new Set(classification.high);
  for (const file of Object.keys(priorities))
    if (!high.has(file)) errors.push(`Unexpected branch priority file: ${file}`);
  for (const file of classification.high) {
    const entry = priorities[file];
    if (!entry) {
      errors.push(`Missing branch priority: ${file}`);
      continue;
    }
    if (!PRIORITIES.includes(entry.default)) errors.push(`Invalid default priority: ${file}`);
    const overrides = entry.overrides ?? [];
    if (!Array.isArray(overrides)) {
      errors.push(`Invalid overrides: ${file}`);
      continue;
    }
    const ranges = [];
    for (const override of overrides) {
      if (
        !Number.isInteger(override.from) ||
        !Number.isInteger(override.to) ||
        override.from < 1 ||
        override.to < override.from
      )
        errors.push(`Invalid override range: ${file}`);
      if (!PRIORITIES.includes(override.priority))
        errors.push(`Invalid override priority: ${file}:${override.from}`);
      if (typeof override.reason !== "string" || !override.reason.trim())
        errors.push(`Missing override reason: ${file}:${override.from}`);
      if (ranges.some(([from, to]) => override.from <= to && override.to >= from))
        errors.push(`Overlapping override ranges: ${file}`);
      ranges.push([override.from, override.to]);
    }
  }
  return errors;
}

// Compatibility helper for existing unit callers. Production reporting uses
// summarizeArmLedger and the reviewed per-arm ledger.
export function summarizeBranchCoverage(report, classification, priorities) {
  const errors = validateBranchPriorities(classification, priorities);
  if (errors.length) throw new Error(errors.join("\n"));
  const totals = Object.fromEntries(
    PRIORITIES.map((priority) => [priority, { covered: 0, total: 0, uncovered: [] }]),
  );
  for (const file of classification.high) {
    const entry = report[resolve(root, file)] ?? report[file];
    if (!entry?.b) continue;
    for (const [branchKey, counts] of Object.entries(entry.b)) {
      const mapping = entry.branchMap?.[branchKey];
      if (!mapping || !Array.isArray(counts)) continue;
      counts.forEach((count, index) => {
        const line = mapping.locations?.[index]?.start?.line ?? mapping.loc?.start?.line ?? 1;
        const override = (priorities[file].overrides ?? []).find(
          ({ from, to }) => line >= from && line <= to,
        );
        const priority = override?.priority ?? priorities[file].default;
        const total = totals[priority];
        total.total++;
        if (count > 0) total.covered++;
        else
          total.uncovered.push({
            file,
            line,
            branch: `${branchKey}.${index + 1}`,
            reason: override?.reason,
          });
      });
    }
  }
  return totals;
}

export function summarizeArmLedger(report, ledger, classification = COVERAGE_CLASSIFICATION) {
  const totals = Object.fromEntries(
    PRIORITIES.map((priority) => [priority, { total: 0, covered: 0, uncovered: [], arms: [] }]),
  );
  const diagnostics = (ledger.diagnostics ?? []).map((item) =>
    item.issue === "coverage entry missing"
      ? {
          issue: "not-reported",
          file: item.file,
          reason: isInstrumentationExcluded(item.file)
            ? "instrumentation-excluded"
            : "coverage-entry-missing",
        }
      : item,
  );
  const records = new Map();
  const identity = (file, key, index) => `${file}#${key}.${index}`;

  for (const arm of ledger.arms ?? []) {
    const id = identity(arm.file, arm.runtime?.key ?? arm.key, arm.runtime?.index ?? arm.index);
    if (records.has(id)) diagnostics.push({ issue: "duplicate ledger arm", id });
    records.set(id, arm);
    if (!PRIORITIES.includes(arm.priority)) diagnostics.push({ issue: "invalid priority", id });
    if (!REVIEW_STATUSES.has(arm.status))
      diagnostics.push({ issue: "invalid status", id, status: arm.status });
    else if (arm.status !== "reviewed") diagnostics.push({ issue: arm.status, id });
    if (arm.source?.line == null) diagnostics.push({ issue: "missing location", id });
  }

  const expected = new Set();
  for (const file of classification.high) {
    const entry = report[resolve(root, file)] ?? report[file];
    if (!entry) {
      diagnostics.push({
        issue: "not-reported",
        file,
        reason: isInstrumentationExcluded(file)
          ? "instrumentation-excluded"
          : "coverage-entry-missing",
      });
      continue;
    }
    if (
      entry.b !== undefined &&
      (!entry.b || typeof entry.b !== "object" || Array.isArray(entry.b))
    )
      throw new Error(`Invalid coverage branch map for ${file}`);
    for (const [key, counts] of Object.entries(entry.b ?? {})) {
      if (!Array.isArray(counts)) throw new Error(`Invalid branch counts for ${file}#${key}`);
      const mapping = entry.branchMap?.[key];
      if (!mapping) throw new Error(`Missing branch mapping for ${file}#${key}`);
      if (!Array.isArray(mapping.locations))
        throw new Error(`Missing branch arm locations for ${file}#${key}`);
      if (counts.length !== mapping.locations.length)
        throw new Error(`Branch location count mismatch for ${file}#${key}`);
      counts.forEach((count, index) => {
        if (!Number.isFinite(count) || count < 0)
          throw new Error(`Invalid branch count for ${file}#${key}.${index}`);
        const id = identity(file, key, index);
        expected.add(id);
        const arm = records.get(id);
        if (!arm) {
          diagnostics.push({ issue: "ledger arm missing", id });
          return;
        }
        if (!PRIORITIES.includes(arm.priority)) return;
        const bucket = totals[arm.priority];
        const currentArm = { ...arm, count, covered: count > 0 };
        bucket.total++;
        if (count > 0) bucket.covered++;
        else bucket.uncovered.push(currentArm);
        bucket.arms.push(currentArm);
      });
    }
  }
  for (const id of records.keys())
    if (!expected.has(id)) diagnostics.push({ issue: "unexpected ledger arm", id });
  const invalidStatuses = diagnostics.filter((item) => item.issue === "invalid status");
  if (invalidStatuses.length)
    throw new Error(
      invalidStatuses.map((item) => `Invalid assessment status: ${item.id}`).join("\n"),
    );
  const uniqueDiagnostics = [
    ...new Map(
      diagnostics.map((item) => [
        `${item.issue ?? "other"}:${item.id ?? item.file ?? JSON.stringify(item)}`,
        item,
      ]),
    ).values(),
  ];
  return {
    totals,
    diagnostics: uniqueDiagnostics,
    statusCounts: (ledger.arms ?? []).reduce((out, arm) => {
      out[arm.status] = (out[arm.status] ?? 0) + 1;
      return out;
    }, {}),
  };
}

export function formatBranchCoverage(result, { all = false } = {}) {
  const totals = result.totals ?? result;
  const lines = [];
  for (const priority of PRIORITIES) {
    const bucket = totals[priority];
    lines.push(
      `${priority}: ${bucket.covered}/${bucket.total} (${bucket.total ? ((bucket.covered / bucket.total) * 100).toFixed(1) : "0.0"}%)`,
    );
    const details = all ? (bucket.arms ?? []) : bucket.uncovered;
    for (const arm of details) {
      const line = arm.source?.line ?? "?";
      const key = arm.runtime?.key ?? arm.key;
      const index = arm.runtime?.index ?? arm.index;
      lines.push(
        `  ${arm.file}:${line} ${key}.${index + 1} ${arm.covered ? "covered" : "uncovered"} [${arm.status}] ${arm.arm} — ${arm.impact}`,
      );
    }
  }
  if (result.statusCounts) lines.push(`status: ${JSON.stringify(result.statusCounts)}`);
  if (result.diagnostics?.length) {
    const counts = result.diagnostics.reduce((out, item) => {
      out[item.issue ?? "other"] = (out[item.issue ?? "other"] ?? 0) + 1;
      return out;
    }, {});
    lines.push(`diagnostics: ${JSON.stringify(counts)}`);
    for (const diagnostic of result.diagnostics) lines.push(`  ${JSON.stringify(diagnostic)}`);
  }
  return lines.join("\n");
}

export function validateBranchCoverageThresholds(
  totals,
  thresholds = { high: 100, medium: 95, low: 75 },
) {
  const errors = [];
  const results = {};
  for (const [priority, threshold] of Object.entries(thresholds)) {
    const bucket = totals[priority];
    const covered = bucket?.covered ?? 0;
    const total = bucket?.total ?? 0;
    const pct = total ? (100 * covered) / total : 0;
    results[priority] = { covered, total, pct, threshold };
    if (pct < threshold)
      errors.push(`${priority} branch coverage ${pct.toFixed(2)}% is below ${threshold}%`);
  }
  return { results, errors };
}

export function reportBranchPriorities({
  reportPath = resolve(root, "coverage/coverage-final.json"),
  ledgerPath = resolve(root, "scripts/branch-arm-assessments.json"),
  all = process.argv.includes("--all"),
} = {}) {
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  return formatBranchCoverage(summarizeArmLedger(report, ledger), { all });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(reportBranchPriorities());
  } catch (error) {
    console.error(`[branch-priorities] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
