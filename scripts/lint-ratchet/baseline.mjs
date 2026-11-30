// Pure data helpers for the lint ratchet: a baseline maps each file to its rules and a count
// per rule. A file or rule that is not listed has a count of zero.
export const BASELINE_VERSION = 1;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortedKeys(object) {
  return Object.keys(object).sort();
}

function unionKeys(left, right) {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
}

function assertRuleCounts(file, rules) {
  if (!isPlainObject(rules)) throw new Error(`lint baseline: ${file} must map rules to counts`);
  for (const [rule, count] of Object.entries(rules)) {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`lint baseline: ${file} ${rule} must be a positive integer`);
    }
  }
}

export function parseBaseline(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`lint baseline: not valid JSON: ${error.message}`, { cause: error });
  }
  if (!isPlainObject(data) || data.version !== BASELINE_VERSION || !isPlainObject(data.files)) {
    throw new Error(`lint baseline: expected { "version": ${BASELINE_VERSION}, "files": {} }`);
  }
  for (const [file, rules] of Object.entries(data.files)) assertRuleCounts(file, rules);
  return { version: BASELINE_VERSION, files: data.files };
}

export function formatBaseline(files) {
  const sorted = {};
  for (const file of sortedKeys(files)) {
    const rules = files[file];
    sorted[file] = Object.fromEntries(sortedKeys(rules).map((rule) => [rule, rules[rule]]));
  }
  return `${JSON.stringify({ version: BASELINE_VERSION, files: sorted }, null, 2)}\n`;
}

export function detailKey(file, rule) {
  return `${file}\0${rule}`;
}

function addFinding(counts, details, diagnostic) {
  const rules = (counts[diagnostic.file] ??= {});
  rules[diagnostic.rule] = (rules[diagnostic.rule] ?? 0) + 1;
  const key = detailKey(diagnostic.file, diagnostic.rule);
  const list = details.get(key) ?? [];
  list.push(diagnostic);
  details.set(key, list);
}

// A file linted by both tsconfig groups reports the same finding twice; count it once.
export function tally(diagnostics) {
  const seen = new Set();
  const counts = {};
  const details = new Map();
  for (const diagnostic of diagnostics) {
    const { file, rule, line, column, message } = diagnostic;
    const identity = JSON.stringify([file, rule, line, column, message]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    addFinding(counts, details, diagnostic);
  }
  return { counts, details };
}

function diffRules(file, before, now) {
  const added = [];
  const stale = [];
  for (const rule of unionKeys(before, now)) {
    const was = before[rule] ?? 0;
    const is = now[rule] ?? 0;
    if (is > was) added.push({ file, rule, was, is });
    if (is < was) stale.push({ file, rule, was, is });
  }
  return { added, stale };
}

export function compare(before, now) {
  const added = [];
  const stale = [];
  for (const file of unionKeys(before, now)) {
    const diff = diffRules(file, before[file] ?? {}, now[file] ?? {});
    added.push(...diff.added);
    stale.push(...diff.stale);
  }
  return { added, stale };
}

export function pickFiles(files, wanted) {
  const keep = new Set(wanted);
  return Object.fromEntries(Object.entries(files).filter(([file]) => keep.has(file)));
}

function mergeCounts(left = {}, right = {}) {
  const merged = { ...left };
  for (const [rule, count] of Object.entries(right)) merged[rule] = (merged[rule] ?? 0) + count;
  return merged;
}

// A moved file keeps its baseline entry. Entries already under the new path are summed in.
export function carryRenames(files, renames) {
  const next = { ...files };
  for (const { from, to } of renames) {
    const entry = next[from];
    if (entry === undefined || from === to) continue;
    delete next[from];
    next[to] = mergeCounts(next[to], entry);
  }
  return next;
}

// Reads the output of: git diff -M --name-status -z
export function parseRenames(output) {
  const tokens = output.split("\0");
  const renames = [];
  let index = 0;
  while (index < tokens.length && tokens[index] !== "") {
    const status = tokens[index];
    const isMove = status.startsWith("R") || status.startsWith("C");
    if (status.startsWith("R")) renames.push({ from: tokens[index + 1], to: tokens[index + 2] });
    index += isMove ? 3 : 2;
  }
  return renames;
}
