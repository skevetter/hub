import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export const PROGRESS_FILE = "progress.log";

/** Where the progress reporter writes. A shard with a report directory writes there, so an upload step finds it. */
export function progressPath(env, directory) {
  return join(env.TEST_SHARD_REPORT_DIR || directory, PROGRESS_FILE);
}

export function resetProgress(reportDir) {
  if (reportDir) rmSync(join(reportDir, PROGRESS_FILE), { force: true });
}

/** One line per event, written as it happens so a killed run still names its files. */
export function recordProgress(path, event, file) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${new Date().toISOString()} ${event} ${file}\n`);
}

/** Files whose last recorded event is a start, in start order. */
export function unfinishedFiles(text) {
  const last = new Map();
  for (const line of text.split("\n")) {
    const [, event, ...name] = line.split(" ");
    if (event === "start" || event === "end") last.set(name.join(" "), event);
  }
  return [...last].filter(([, event]) => event === "start").map(([file]) => file);
}

export function readUnfinished(reportDir) {
  if (!reportDir) return [];
  try {
    return unfinishedFiles(readFileSync(join(reportDir, PROGRESS_FILE), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
