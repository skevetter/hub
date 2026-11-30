import { useBefore } from "../components/app/clock.js";
import {
  webhookKeyStatus,
  type WebhookKeyRecord,
  type WebhookKeyStatus,
} from "./webhook-keys-model.js";

/** Status that flips at the key's expiry instant. A pinned time bypasses the clock, for tests. */
export function useWebhookKeyStatus(
  key: Pick<WebhookKeyRecord, "revokedAt" | "expiresAt">,
  pinnedNow?: number,
): WebhookKeyStatus {
  const live = useBefore(key.expiresAt === null ? Number.NaN : new Date(key.expiresAt).getTime());
  if (pinnedNow !== undefined) return webhookKeyStatus(key, pinnedNow);
  if (key.revokedAt !== null) return "revoked";
  if (key.expiresAt === null) return "active";
  return live ? "expiring" : "expired";
}
