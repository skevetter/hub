import { retryAdvice } from "../failures/index.js";

export const MAX_TERMINAL_NOTIFICATION_ATTEMPTS = 8;
const BASE_DELAY_MS = 15_000;
const MAX_DELAY_MS = 15 * 60_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

type TerminalNotificationRetry = { abandon: true } | { abandon: false; retryAt: Date };

export function nextTerminalNotificationAttempt(
  error: unknown,
  attempts: number,
  now: Date,
): TerminalNotificationRetry {
  const advice = retryAdvice(error);
  if (!advice.retryable || attempts >= MAX_TERMINAL_NOTIFICATION_ATTEMPTS) {
    return { abandon: true };
  }
  const { retryAfterMs } = advice;
  if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0 || retryAfterMs > MAX_RETRY_AFTER_MS) {
    return { abandon: true };
  }
  const retryAtMs =
    now.getTime() + Math.ceil(Math.max(retryAfterMs, backoffWithJitterMs(attempts)));
  return Math.abs(retryAtMs) <= MAX_DATE_MS
    ? { abandon: false, retryAt: new Date(retryAtMs) }
    : { abandon: true };
}

function backoffWithJitterMs(attempts: number): number {
  const delayMs = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempts - 1));
  return (delayMs / 2) * (1 + Math.random());
}
