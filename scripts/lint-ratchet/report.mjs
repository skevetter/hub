import { detailKey } from "./baseline.mjs";

const UPDATE_COMMAND = "node scripts/lint-ratchet.mjs --update";

function byFileThenRule(left, right) {
  return left.file.localeCompare(right.file) || left.rule.localeCompare(right.rule);
}

function addedLines(entry, details) {
  const found = details.get(detailKey(entry.file, entry.rule)) ?? [];
  const header = `new violation [${entry.rule}] (baseline ${entry.was}, now ${entry.is})`;
  return found.map(
    (item) => `${item.file}:${item.line}:${item.column}: ${header}: ${item.message}`,
  );
}

function staleLine(entry) {
  return `${entry.file}: baseline can be lowered [${entry.rule}] (baseline ${entry.was}, now ${entry.is})`;
}

export function reportLines(result, details) {
  const lines = [...result.added]
    .sort(byFileThenRule)
    .flatMap((entry) => addedLines(entry, details));
  lines.push(...[...result.stale].sort(byFileThenRule).map(staleLine));
  if (result.stale.length > 0) {
    lines.push(
      `lint ratchet: ${UPDATE_COMMAND} lowers the baseline and moves entries of renamed files`,
    );
  }
  return lines;
}

export function raisedLines(raised) {
  const lines = [...raised]
    .sort(byFileThenRule)
    .map(
      (entry) =>
        `${entry.file}: baseline was raised [${entry.rule}] (base ${entry.was}, now ${entry.is})`,
    );
  if (raised.length > 0)
    lines.push("lint ratchet: a baseline never goes up; fix the findings instead");
  return lines;
}

// Only an increase fails. A fix that leaves the baseline higher is reported, and a separate
// --update lowers it, so pull requests do not all edit the baseline.
export function summaryLine(result, total, raised = 0) {
  if (result.added.length + raised === 0) {
    const lowerable =
      result.stale.length === 0 ? "" : `, ${result.stale.length} entries can be lowered`;
    return `lint ratchet: ok (${total} finding(s) held by the baseline${lowerable})`;
  }
  return `lint ratchet: failed, ${result.added.length} rule(s) over the baseline, ${raised} raised`;
}
