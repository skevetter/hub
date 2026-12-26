import type { TerminalCapture } from "./index.js";

/**
 * Hands a script its token over the terminal's input. A terminal cannot be created with an
 * environment, and its arguments are visible in the host's process list, so the wrapper turns
 * echo off, says it is ready, and reads one line.
 */

/** How long the wrapper waits for the line before it says the token never came. */
const TOKEN_WAIT_SECONDS = 30;
export const TOKEN_NOT_RECEIVED_REASON = "The GitHub token did not reach the script.";
/** A shorter piece of a token at the edge of a capture is left alone. */
const SHORTEST_MASKED_PIECE = 8;
const MASK = "[token]";

const readyMarker = (markerId: string): string => `__HUB_READY_${markerId}__`;
const lostMarker = (markerId: string): string => `__HUB_NO_TOKEN_${markerId}__`;

/** The shell that runs before the script and leaves the token in `GH_TOKEN`. */
export function tokenPreamble(
  markerId: string,
  lingerSeconds: number,
  waitSeconds = TOKEN_WAIT_SECONDS,
): string {
  const lost = `printf '\\n${lostMarker(markerId)}\\n'`;
  const giveUp = `{ ${lost}; sleep ${String(lingerSeconds)}; exit 1; }`;
  return `stty -echo || ${giveUp}; (sleep ${String(waitSeconds)}; ${lost}) & w=$!; printf '\\n${readyMarker(markerId)}\\n'; IFS= read -r GH_TOKEN; kill "$w" 2>/dev/null; stty echo; [ -n "$GH_TOKEN" ] || ${giveUp}; export GH_TOKEN; `;
}

export interface TokenView {
  /** The script's own part of the capture, with the token masked. */
  capture: TerminalCapture;
  /** The wrapper gave up waiting for the token. */
  lost: boolean;
}

/** Answers the wrapper once and keeps the token out of everything read back from the terminal. */
export class TokenHandover {
  private sent = false;

  constructor(
    private readonly token: string,
    private readonly markerId: string,
    private readonly send: (data: string) => void,
  ) {}

  read({ lines, totalLines }: TerminalCapture): TokenView {
    const ready = lines.findIndex((line) => line.trim() === readyMarker(this.markerId));
    if (ready !== -1) this.answer();
    const own = lines.slice(ready + 1);
    return {
      capture: {
        lines: maskToken(own, this.token),
        totalLines: totalLines - (lines.length - own.length),
      },
      lost: own.some((line) => line.trim() === lostMarker(this.markerId)),
    };
  }

  private answer(): void {
    if (this.sent) return;
    try {
      this.send(`${this.token}\n`);
      this.sent = true;
    } catch {
      // Nothing left Hub, so the next capture tries again until the wrapper gives up.
    }
  }
}

/**
 * Masks a token the script printed, also when the terminal wrapped it over lines or a capture
 * starts or ends inside it. The number of lines stays the same.
 *
 * It runs on every screen read, so it uses no patterns: compiling two for each length of a
 * stateless GitHub token, about 520 characters, stops the whole process for seconds.
 */
export function maskToken(lines: readonly string[], token: string): string[] {
  if (lines.length === 0 || token === "") return [...lines];
  const joined = lines.join("\n");
  // The text as the script printed it, and where each of its characters sits on the screen.
  const text = lines.join("").replaceAll("\n", "");
  const offsets: number[] = [];
  for (let offset = 0; offset < joined.length; offset += 1) {
    if (joined[offset] !== "\n") offsets.push(offset);
  }
  let masked = "";
  let copied = 0;
  for (const [start, end] of tokenRanges(text, token)) {
    // A range is never empty and lies inside the text, so both offsets exist.
    const from = offsets[start] ?? 0;
    const to = (offsets[end - 1] ?? 0) + 1;
    const breaks = joined.slice(from, to).replaceAll(/[^\n]/gu, "");
    masked += `${joined.slice(copied, from)}${MASK}${breaks}`;
    copied = to;
  }
  return (masked + joined.slice(copied)).split("\n");
}

/** Where the token, or a piece of it at either edge, sits in the text, in order. */
function tokenRanges(text: string, token: string): [start: number, end: number][] {
  const ranges: [number, number][] = [];
  let end = 0;
  for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, end)) {
    end = at + token.length;
    ranges.push([at, end]);
  }
  const longest = token.length - 1;
  // The end of a token whose start has scrolled out of the capture.
  const first = ranges[0]?.[0] ?? text.length;
  for (let length = Math.min(longest, first); length >= SHORTEST_MASKED_PIECE; length -= 1) {
    if (!text.startsWith(token.slice(-length))) continue;
    ranges.unshift([0, length]);
    end = Math.max(end, length);
    break;
  }
  // The start of a token which is still being printed.
  for (
    let length = Math.min(longest, text.length - end);
    length >= SHORTEST_MASKED_PIECE;
    length -= 1
  ) {
    if (!text.endsWith(token.slice(0, length))) continue;
    ranges.push([text.length - length, text.length]);
    break;
  }
  return ranges;
}
