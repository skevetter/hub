import { useBefore } from "../components/app/clock.js";
import {
  webhookKeyStatus,
  type WebhookKeyRecord,
  type WebhookKeyStatus,
} from "./webhook-keys-model.js";

function watchedExpiry(
  { revokedAt, expiresAt }: Pick<WebhookKeyRecord, "revokedAt" | "expiresAt">,
  pinnedNow: number | undefined,
): number {
  if (pinnedNow !== undefined || revokedAt !== null || expiresAt === null) return Number.NaN;
  return new Date(expiresAt).getTime();
}

/** Status that flips at the key's expiry instant. A pinned time bypasses the clock, for tests. */
export function useWebhookKeyStatus(
  key: Pick<WebhookKeyRecord, "revokedAt" | "expiresAt">,
  pinnedNow?: number,
): WebhookKeyStatus {
  const live = useBefore(watchedExpiry(key, pinnedNow));
  if (pinnedNow !== undefined) return webhookKeyStatus(key, pinnedNow);
  if (key.revokedAt !== null) return "revoked";
  if (key.expiresAt === null) return "active";
  return live ? "expiring" : "expired";
}
