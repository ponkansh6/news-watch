import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COVERAGE_CLASSIFICATION } from "./coverage-policy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const report = JSON.parse(readFileSync(resolve(root, "coverage/coverage-final.json"), "utf8"));
const result = { files: [], arms: [], diagnostics: [] };
for (const file of COVERAGE_CLASSIFICATION.high) {
  const entry = report[resolve(root, file)] ?? report[file];
  if (!entry) {
    result.files.push({ file, status: "not-reported" });
    continue;
  }
  const source = readFileSync(resolve(root, file), "utf8").split(/\r?\n/);
  let total = 0;
  for (const [key, counts] of Object.entries(entry.b ?? {})) {
    const branch = entry.branchMap?.[key];
    if (!branch || !Array.isArray(counts)) {
      result.diagnostics.push({ file, key, issue: "invalid branch mapping" });
      continue;
    }
    if (branch.locations?.length !== counts.length)
      result.diagnostics.push({ file, key, issue: "location count mismatch" });
    counts.forEach((count, index) => {
      const location = branch.locations?.[index] ?? null;
      const line = location?.start?.line ?? null;
      const parentLine = branch.loc?.start?.line ?? null;
      if (line === null)
        result.diagnostics.push({ file, key, index, issue: "missing arm location" });
      if (typeof count !== "number")
        result.diagnostics.push({ file, key, index, issue: "invalid count" });
      result.arms.push({
        file,
        key,
        index,
        type: branch.type,
        location,
        parent: branch.loc,
        snippet: parentLine
          ? source.slice(Math.max(0, parentLine - 2), parentLine + 2).join("\n")
          : null,
        count,
        status: "unreviewed",
      });
      total++;
    });
  }
  result.files.push({ file, status: total ? "reported" : "zero-arms", arms: total });
}
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
