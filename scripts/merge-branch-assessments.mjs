import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COVERAGE_CLASSIFICATION } from "./coverage-policy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const coverage = JSON.parse(readFileSync(resolve(root, "coverage/coverage-final.json"), "utf8"));
const parts = [1, 2, 3].map((number) =>
  JSON.parse(
    readFileSync(resolve(root, `scripts/branch-assessment-parts/part-0${number}.json`), "utf8"),
  ),
);
const validPriorities = new Set(["high", "medium", "low"]);
const arms = [];
const diagnostics = parts.flatMap((part) => part.diagnostics ?? []);
const expected = new Set();
const runtimeIds = new Set();
const persistentIds = new Set();
const errors = [];
const sourceCache = new Map();
const mappings = new Map();
const armCounts = new Map();

function normalize(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim();
}

function sourceLines(file) {
  if (!sourceCache.has(file))
    sourceCache.set(file, readFileSync(resolve(root, file), "utf8").split(/\r?\n/u));
  return sourceCache.get(file);
}

for (const file of COVERAGE_CLASSIFICATION.high) {
  const entry = coverage[resolve(root, file)] ?? coverage[file];
  if (!entry) {
    diagnostics.push({ file, issue: "coverage entry missing" });
    continue;
  }
  for (const [key, counts] of Object.entries(entry.b ?? {}))
    counts.forEach((count, index) => {
      const id = `${file}#${key}.${index}`;
      expected.add(id);
      mappings.set(id, entry.branchMap?.[key]);
      armCounts.set(id, count);
    });
  if (!Object.values(entry.b ?? {}).some((counts) => Array.isArray(counts) && counts.length))
    diagnostics.push({ file, issue: "zero measured branches" });
}

function semantic(type, index, armCount, source, location, file) {
  if (type === "if" || type === "cond-expr")
    return index === 0
      ? "condition true"
      : index === 1
        ? "condition false"
        : `condition outcome ${index + 1}`;
  if (type === "binary-expr") {
    const operator = source.match(/&&|\|\||\?\?/u)?.[0];
    return index === 0
      ? `left operand short-circuit path${operator ? ` (${operator})` : ""}`
      : index === 1
        ? `right operand evaluated${operator ? ` (${operator})` : ""}`
        : `operand ${index + 1} evaluated`;
  }
  const line = location?.start?.line ? (sourceLines(file)[location.start.line - 1] ?? "") : "";
  if (type === "switch") {
    const match = line.match(/\b(case\s+[^:]+|default)\s*:/u);
    return match?.[1] ?? `switch arm ${index + 1} of ${armCount} (case unresolved)`;
  }
  if (type === "default-arg") {
    const match = source.match(/([\w$]+)\s*=\s*([^,\n}]+)/u);
    return match
      ? `argument ${match[1]} omitted/undefined uses ${match[2].trim()}`
      : "argument omitted/undefined uses default";
  }
  return `arm ${index + 1} of ${armCount}`;
}

const pending = [];
for (const part of parts) {
  for (const record of part.arms ?? []) {
    const runtimeId = `${record.file}#${record.key}.${record.index}`;
    if (runtimeIds.has(runtimeId)) errors.push(`Duplicate runtime ID: ${runtimeId}`);
    runtimeIds.add(runtimeId);
    if (!validPriorities.has(record.priority)) errors.push(`Invalid priority: ${runtimeId}`);
    for (const field of ["type", "source", "arm", "impact", "evidence", "status"])
      if (record[field] === undefined || record[field] === null || record[field] === "")
        errors.push(`Missing ${field}: ${runtimeId}`);

    const mapping = mappings.get(runtimeId);
    const location = mapping?.locations?.[record.index] ?? null;
    const parent = mapping?.loc ?? null;
    const snippet = normalize(record.source?.snippet);
    const label = semantic(
      record.type,
      record.index,
      mapping?.locations?.length ?? 1,
      snippet,
      location,
      record.file,
    );
    const context = {
      range: parent
        ? [parent.start?.line, parent.start?.column, parent.end?.line, parent.end?.column]
        : [record.source?.parentLine ?? record.source?.line ?? null, null, null, null],
      armRange: location
        ? [location.start?.line, location.start?.column, location.end?.line, location.end?.column]
        : null,
      snippet,
    };
    pending.push({ record, runtimeId, label, context, location });
  }
}

const occurrences = new Map();
for (const item of pending) {
  const anchor = JSON.stringify([item.record.file, item.record.type, item.context]);
  const occurrence = (occurrences.get(anchor) ?? 0) + 1;
  occurrences.set(anchor, occurrence);
  const fingerprint = [
    item.record.file,
    item.record.type,
    item.context.snippet,
    JSON.stringify(item.context.range),
    JSON.stringify(item.context.armRange),
    item.label,
    `source-occurrence:${occurrence}`,
  ].join("\0");
  const id = createHash("sha256").update(fingerprint).digest("hex");
  if (persistentIds.has(id)) errors.push(`Duplicate persistent ID: ${item.runtimeId}`);
  persistentIds.add(id);
  arms.push({
    ...item.record,
    count: armCounts.get(item.runtimeId),
    covered: armCounts.get(item.runtimeId) > 0,
    semanticArm: item.label,
    sourceContext: { ...item.context, occurrence },
    id,
    runtime: { key: String(item.record.key), index: item.record.index },
  });
}

for (const id of expected) if (!runtimeIds.has(id)) errors.push(`Missing arm: ${id}`);
for (const id of runtimeIds) if (!expected.has(id)) errors.push(`Unexpected arm: ${id}`);

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  const uniqueDiagnostics = [
    ...new Map(
      diagnostics.map((item) => [
        `${item.file ?? ""}\0${item.issue ?? ""}\0${item.reason ?? ""}`,
        item,
      ]),
    ).values(),
  ];
  const output = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    arms,
    diagnostics: uniqueDiagnostics,
  };
  writeFileSync(
    resolve(root, "scripts/branch-arm-assessments.json"),
    `${JSON.stringify(output, null, 2)}\n`,
  );
  console.log(
    `Merged ${arms.length} arms. Persistent IDs unique: ${persistentIds.size}. Diagnostics: ${uniqueDiagnostics.length}.`,
  );
}
