import { resolveHubDataDirectory } from "../data-directory.js";

export interface WebhookSpoolSettings {
  directory: string;
  enabled: boolean;
  maxBytes: number;
  maxFiles: number;
}

export function readWebhookSpoolSettings(
  environment: NodeJS.ProcessEnv = process.env,
): WebhookSpoolSettings {
  return {
    directory: resolveHubDataDirectory({ environment }),
    enabled: environment["PASEO_HUB_WEBHOOK_SPOOL"]?.trim() !== "off",
    maxBytes: readCap(environment, "PASEO_HUB_WEBHOOK_SPOOL_MAX_BYTES", 64 * 1024 * 1024),
    maxFiles: readCap(environment, "PASEO_HUB_WEBHOOK_SPOOL_MAX_FILES", 2000),
  };
}

function readCap(environment: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = environment[name]?.trim();
  if (raw === undefined) return fallback;
  const value = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return value;
}
