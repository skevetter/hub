const CONTEXT = 2;
/** Above this many line pairs the table costs too much: show the two texts whole instead. */
const MAX_CELLS = 4_000_000;

interface Line {
  mark: " " | "+" | "-";
  text: string;
}

/**
 * The changed lines of two documents, marked `+` and `-`, with a little unchanged text around
 * each change. Empty when the two are the same.
 */
export function lineDiff(before: string, after: string): string {
  const lines = compare(splitLines(before), splitLines(after));
  const changed = lines.flatMap((line, index) => (line.mark === " " ? [] : [index]));
  const shown: string[] = [];
  let last = -1;
  for (let index = 0; index < lines.length; index++) {
    if (!changed.some((at) => Math.abs(at - index) <= CONTEXT)) continue;
    if (shown.length > 0 && index > last + 1) shown.push("  …");
    const line = lines[index];
    if (line !== undefined) shown.push(`${line.mark} ${line.text}`);
    last = index;
  }
  return shown.join("\n");
}

function splitLines(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/u, "").split("\n");
}

function compare(before: readonly string[], after: readonly string[]): Line[] {
  if (before.length * after.length > MAX_CELLS) {
    return [
      ...before.map((text): Line => ({ mark: "-", text })),
      ...after.map((text): Line => ({ mark: "+", text })),
    ];
  }
  return walk(before, after, commonLengths(before, after));
}

/** Follows the longest common subsequence through both documents. */
function walk(before: readonly string[], after: readonly string[], common: number[][]): Line[] {
  const lines: Line[] = [];
  let left = 0;
  let right = 0;
  while (left < before.length || right < after.length) {
    const mark = step(before, after, common, { left, right });
    lines.push({ mark, text: (mark === "+" ? after[right] : before[left]) ?? "" });
    if (mark !== "+") left++;
    if (mark !== "-") right++;
  }
  return lines;
}

function step(
  before: readonly string[],
  after: readonly string[],
  common: number[][],
  { left, right }: { left: number; right: number },
): Line["mark"] {
  if (left >= before.length) return "+";
  if (right >= after.length) return "-";
  if (before[left] === after[right]) return " ";
  return (common[left + 1]?.[right] ?? 0) >= (common[left]?.[right + 1] ?? 0) ? "-" : "+";
}

/** `[i][j]` is the longest common subsequence of `before` from i and `after` from j. */
function commonLengths(before: readonly string[], after: readonly string[]): number[][] {
  const table = Array.from({ length: before.length + 1 }, () =>
    Array.from({ length: after.length + 1 }, () => 0),
  );
  for (let left = before.length - 1; left >= 0; left--) {
    for (let right = after.length - 1; right >= 0; right--) {
      const row = table[left];
      if (row === undefined) continue;
      row[right] =
        before[left] === after[right]
          ? (table[left + 1]?.[right + 1] ?? 0) + 1
          : Math.max(table[left + 1]?.[right] ?? 0, row[right + 1] ?? 0);
    }
  }
  return table;
}
