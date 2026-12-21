import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertCoverageClassification,
  COVERAGE_CLASSIFICATION,
  HIGH_STATEMENT_THRESHOLD,
  LOW_STATEMENT_THRESHOLD,
  validateCoverageSummary,
} from "./coverage-policy.mjs";
import {
  summarizeArmLedger,
  validateBranchCoverageThresholds,
} from "./report-branch-priorities.mjs";

const root = resolve(import.meta.dirname, "..");
const reportPath = process.env.COVERAGE_JSON || resolve(root, "coverage/coverage-summary.json");
const branchReportPath =
  process.env.COVERAGE_BRANCH_JSON || resolve(root, "coverage/coverage-final.json");
const ledgerPath = resolve(root, "scripts/branch-arm-assessments.json");
assertCoverageClassification(root);
if (!existsSync(reportPath)) {
  console.error(`[coverage-check] Coverage report not found: ${reportPath}`);
  process.exit(2);
}

const report = JSON.parse(readFileSync(reportPath, "utf8"));
const errors = validateCoverageSummary(report);
function aggregate(files) {
  let covered = 0;
  let total = 0;
  for (const file of files) {
    const row = report[resolve(root, file)] ?? report[file];
    covered += row?.statements?.covered ?? 0;
    total += row?.statements?.total ?? 0;
  }
  return { covered, total, pct: total ? (100 * covered) / total : 0 };
}
const high = aggregate(COVERAGE_CLASSIFICATION.high);
const low = aggregate(COVERAGE_CLASSIFICATION.low);
const branchReport = JSON.parse(readFileSync(branchReportPath, "utf8"));
const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
const branchSummary = summarizeArmLedger(branchReport, ledger);
const branchValidation = validateBranchCoverageThresholds(branchSummary.totals);
const branchErrors = [...branchValidation.errors];
for (const [priority, result] of Object.entries(branchValidation.results)) {
  console.log(
    `${priority} branch coverage: ${result.pct.toFixed(2)}% (${result.covered}/${result.total}), target ${result.threshold}%`,
  );
}
const integrityIssues = new Set([
  "invalid priority",
  "invalid status",
  "unresolved",
  "provisional",
  "stale",
  "unreviewed",
  "duplicate ledger arm",
  "ledger arm missing",
  "unexpected ledger arm",
]);
for (const diagnostic of branchSummary.diagnostics)
  if (integrityIssues.has(diagnostic.issue))
    branchErrors.push(
      `Branch assessment integrity: ${diagnostic.issue} ${diagnostic.id ?? diagnostic.file ?? ""}`,
    );
const lowBranch = branchSummary.totals.low;
console.log(
  `High importance: ${high.pct.toFixed(2)}% (${high.covered}/${high.total}), each file must reach ${HIGH_STATEMENT_THRESHOLD}%`,
);
console.log(
  `Low importance: ${low.pct.toFixed(2)}% (${low.covered}/${low.total}), target ${LOW_STATEMENT_THRESHOLD}%`,
);
console.log(
  `Low tier metrics remain separate: low-file statements ${low.pct.toFixed(2)}%; low-priority branches ${lowBranch.total ? ((100 * lowBranch.covered) / lowBranch.total).toFixed(2) : "0.00"}%`,
);
if (errors.length || branchErrors.length) {
  for (const error of errors) console.error(`[coverage-check] ${error}`);
  for (const error of branchErrors) console.error(`[coverage-check] ${error}`);
  process.exit(1);
}
console.log("✅ Coverage policy passed.");
