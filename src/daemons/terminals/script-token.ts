import type { TerminalCapture } from "./index.js";

/**
 * Hands a script its token over the terminal's input. A terminal cannot be created with an
 * environment, and its arguments are visible in the host's process list, so the wrapper turns
 * echo off, says it is ready, and reads one line.
 */

/** How long the wrapper waits for the line before it says the token never came. */
export const TOKEN_WAIT_SECONDS = 30;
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
 */
export function maskToken(lines: readonly string[], token: string): string[] {
  if (lines.length === 0 || token === "") return [...lines];
  const mask = (match: string) => `${MASK}${match.replaceAll(/[^\n]/gu, "")}`;
  let text = lines.join("\n").replaceAll(new RegExp(wrapped(token), "gu"), mask);
  for (let length = token.length - 1; length >= SHORTEST_MASKED_PIECE; length -= 1) {
    text = text
      .replace(new RegExp(`^${wrapped(token.slice(-length))}`, "u"), mask)
      .replace(new RegExp(`${wrapped(token.slice(0, length))}(?=\\n*$)`, "u"), mask);
  }
  return text.split("\n");
}

/** A pattern for the text with a line break allowed between any two of its characters. */
function wrapped(text: string): string {
  return Array.from(text, (character) => character.replace(/[$()*+.?[\\\]^{|}]/u, "\\$&")).join(
    "\\n?",
  );
}
