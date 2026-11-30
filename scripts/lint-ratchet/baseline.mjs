// Pure data helpers for the lint ratchet: a baseline maps each file to its rules and a count
// per rule. A file or rule that is not listed has a count of zero. File and rule names are
// data, so every map is a null-prototype object and every read checks for an own key.
export const BASELINE_VERSION = 1;

export function dict(source = {}) {
  return Object.assign(Object.create(null), source);
}

export function own(object, key) {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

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
  const files = dict();
  for (const [file, rules] of Object.entries(data.files)) {
    assertRuleCounts(file, rules);
    files[file] = dict(rules);
  }
  return { version: BASELINE_VERSION, files };
}

export function formatBaseline(files) {
  const sorted = dict();
  for (const file of sortedKeys(files)) {
    const rules = dict();
    for (const rule of sortedKeys(files[file])) rules[rule] = files[file][rule];
    sorted[file] = rules;
  }
  return `${JSON.stringify({ version: BASELINE_VERSION, files: sorted }, null, 2)}\n`;
}

function isFinding(item) {
  return (
    isPlainObject(item) &&
    typeof item.file === "string" &&
    item.file.length > 0 &&
    typeof item.rule === "string" &&
    item.rule.length > 0 &&
    Number.isInteger(item.line) &&
    Number.isInteger(item.column) &&
    typeof item.message === "string"
  );
}

export function assertFindings(data) {
  if (!Array.isArray(data)) throw new Error("lint ratchet: findings must be a JSON array");
  const index = data.findIndex((item) => !isFinding(item));
  if (index !== -1) {
    throw new Error(`lint ratchet: finding ${index} needs file, rule, line, column and message`);
  }
  return data;
}

export function detailKey(file, rule) {
  return `${file}\0${rule}`;
}

function addFinding(counts, details, diagnostic) {
  const rules = (counts[diagnostic.file] ??= dict());
  rules[diagnostic.rule] = (own(rules, diagnostic.rule) ?? 0) + 1;
  const key = detailKey(diagnostic.file, diagnostic.rule);
  const list = details.get(key) ?? [];
  list.push(diagnostic);
  details.set(key, list);
}

// A file linted by both tsconfig groups reports the same finding twice; count it once.
export function tally(diagnostics) {
  const seen = new Set();
  const counts = dict();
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
    const was = own(before, rule) ?? 0;
    const is = own(now, rule) ?? 0;
    if (is > was) added.push({ file, rule, was, is });
    if (is < was) stale.push({ file, rule, was, is });
  }
  return { added, stale };
}

export function compare(before, now) {
  const added = [];
  const stale = [];
  for (const file of unionKeys(before, now)) {
    const diff = diffRules(file, own(before, file) ?? {}, own(now, file) ?? {});
    added.push(...diff.added);
    stale.push(...diff.stale);
  }
  return { added, stale };
}

export function pickFiles(files, wanted) {
  const picked = dict();
  for (const file of new Set(wanted)) {
    const rules = own(files, file);
    if (rules !== undefined) picked[file] = rules;
  }
  return picked;
}

function mergeCounts(left = {}, right = {}) {
  const merged = dict(left);
  for (const [rule, count] of Object.entries(right))
    merged[rule] = (own(merged, rule) ?? 0) + count;
  return merged;
}

// Every pair is read from the original map, so overlapping pairs (a to b, b to c) do not depend
// on their order. A moved file's entry is summed into one already under the new path.
export function carryRenames(files, renames) {
  const next = dict(files);
  const moved = dict();
  for (const { from, to } of renames) {
    const entry = own(files, from);
    if (entry === undefined || from === to) continue;
    delete next[from];
    moved[to] = mergeCounts(own(moved, to), entry);
  }
  for (const [to, entry] of Object.entries(moved)) next[to] = mergeCounts(own(next, to), entry);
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
