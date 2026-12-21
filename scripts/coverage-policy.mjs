import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";

const SOURCE_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const policyPath = new URL("./coverage-classification.json", import.meta.url);
/** @type {{ high: string[], low: string[] }} */
export const COVERAGE_CLASSIFICATION = JSON.parse(readFileSync(policyPath, "utf8"));
export const HIGH_STATEMENT_THRESHOLD = 100;
export const LOW_STATEMENT_THRESHOLD = 75;

function walk(directory, root) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return walk(path, root);
    const rel = relative(root, path).split("\\").join("/");
    if (rel.startsWith("src/app/.well-known/workflow/")) return [];
    return SOURCE_EXTENSIONS.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) ? [path] : [];
  });
}

export function getClassificationErrors(root) {
  const classified = [...COVERAGE_CLASSIFICATION.high, ...COVERAGE_CLASSIFICATION.low];
  const duplicates = classified.filter((file, index) => classified.indexOf(file) !== index);
  const actual = walk(resolve(root, "src"), root)
    .map((path) => relative(root, path).split("\\").join("/"))
    .sort();
  const listed = [...new Set(classified)].sort();
  return [
    ...duplicates.map((file) => `Duplicate classification: ${file}`),
    ...actual
      .filter((file) => !listed.includes(file))
      .map((file) => `Unclassified source: ${file}`),
    ...listed
      .filter((file) => !actual.includes(file))
      .map((file) => `Stale classification: ${file}`),
  ];
}

export function assertCoverageClassification(root) {
  const errors = getClassificationErrors(root);
  if (errors.length) throw new Error(`Coverage classification failed:\n${errors.join("\n")}`);
}

export function validateCoverageSummary(report) {
  const errors = [];
  const checkFiles = (files, label, threshold, perFile) => {
    let covered = 0;
    let total = 0;
    for (const file of files) {
      const entry = report[resolve(process.cwd(), file)] ?? report[file];
      if (!entry || !entry.statements) {
        if (isCoverageExcluded(file)) continue;
        errors.push(`${label} coverage is missing or empty: ${file}`);
        continue;
      }
      if (entry.statements.total === 0) continue;
      const { covered: fileCovered, total: fileTotal } = entry.statements;
      if (perFile && fileCovered !== fileTotal) {
        errors.push(`${label} coverage below 100%: ${file} (${fileCovered}/${fileTotal})`);
      }
      covered += fileCovered;
      total += fileTotal;
    }
    if (!perFile && total > 0 && (covered / total) * 100 < threshold) {
      errors.push(`${label} aggregate coverage below ${threshold}%: ${covered}/${total}`);
    }
  };
  checkFiles(COVERAGE_CLASSIFICATION.high, "High importance", HIGH_STATEMENT_THRESHOLD, true);
  checkFiles(COVERAGE_CLASSIFICATION.low, "Low importance", LOW_STATEMENT_THRESHOLD, false);
  return errors;
}

function isCoverageExcluded(file) {
  return (
    file === "src/lib/db/index.ts" ||
    file.startsWith("src/lib/db/migrations/") ||
    file.startsWith("src/components/ui/") ||
    file.startsWith("src/app/.well-known/workflow/") ||
    /\.d\.[cm]?ts$/.test(file)
  );
}
