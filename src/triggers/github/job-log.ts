import { outboundFetch } from "../../http/outbound-fetch.js";

/** The most of each failed job's log a run gets, and of how many jobs. */
export const MAX_LOG_LINES = 200;
export const MAX_LOG_CHARS = 20_000;
export const MAX_LOG_JOBS = 3;

const DOWNLOAD_TIMEOUT_MS = 10_000;

/**
 * Downloads a job log from the signed URL GitHub redirects to. The URL grants access by itself, so
 * the request carries no credentials, and it may not redirect anywhere else.
 */
export async function downloadJobLog(request: typeof fetch, location: string): Promise<string> {
  const url = URL.parse(location);
  if (url?.protocol !== "https:") throw new Error("Job log redirect is not an https URL");
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const response = await outboundFetch(request)(url, { signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Job log download answered ${response.status}`);
  }
  return response.text();
}

/** Lines kept after the last error marker: what the runner says about the failure itself. */
const LINES_AFTER_ERROR = 10;

/** Colour codes, built from the escape character so no control character sits in a pattern. */
const TERMINAL_CODES = new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, "gu");
const TIMESTAMP = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /u;

/**
 * The end of a job log. A failed job often goes on to upload artifacts and clean up, so the window
 * ends shortly after the last error marker when there is one, not at the last line.
 */
export function logTail(log: string): string {
  const lines = log
    .replaceAll("\u0000", "")
    .replace(TERMINAL_CODES, "")
    .split("\n")
    .map((line) => line.replace(TIMESTAMP, "").trimEnd());
  while (lines.at(-1) === "") lines.pop();
  const error = lines.findLastIndex((line) => line.startsWith("##[error]"));
  const end = error === -1 ? lines.length : Math.min(lines.length, error + 1 + LINES_AFTER_ERROR);
  const tail = lines.slice(Math.max(0, end - MAX_LOG_LINES), end).join("\n");
  // The round trip replaces a surrogate the cut left without its pair.
  return Buffer.from(tail.slice(-MAX_LOG_CHARS), "utf8").toString("utf8");
}
