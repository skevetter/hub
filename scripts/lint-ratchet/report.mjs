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
  return `${entry.file}: baseline is stale [${entry.rule}] (baseline ${entry.was}, now ${entry.is})`;
}

export function reportLines(result, details) {
  const lines = [...result.added]
    .sort(byFileThenRule)
    .flatMap((entry) => addedLines(entry, details));
  lines.push(...[...result.stale].sort(byFileThenRule).map(staleLine));
  if (result.stale.length > 0) {
    lines.push(`lint ratchet: a fix must lower the baseline, run ${UPDATE_COMMAND}`);
  }
  return lines;
}

export function summaryLine(result, total) {
  if (result.added.length + result.stale.length === 0) {
    return `lint ratchet: ok (${total} finding(s) held by the baseline)`;
  }
  const counts = `${result.added.length} rule(s) over the baseline, ${result.stale.length} stale`;
  return `lint ratchet: failed, ${counts}`;
}
