import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { standardWebhooksKey, type SignatureProfile } from "./api-key-contract.js";

const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const dummySecret = "paseo_whsec_" + randomBytes(32).toString("base64url");

export interface WebhookSigningSettings {
  readonly enabled: boolean;
  readonly githubEnabled: boolean;
  readonly organizationIds: ReadonlySet<string>;
  readonly keyring: ReadonlyMap<string, Buffer>;
  readonly activeKeyId: string | undefined;
}

export function readWebhookSigningSettings(
  env: Readonly<Record<string, string | undefined>>,
): WebhookSigningSettings {
  const enabled = flag(env, "PASEO_HUB_WEBHOOK_HMAC_ENABLED");
  const githubEnabled = flag(env, "PASEO_HUB_WEBHOOK_GITHUB_SIGNATURES_ENABLED");
  if (githubEnabled && !enabled) {
    throw new Error(
      "PASEO_HUB_WEBHOOK_GITHUB_SIGNATURES_ENABLED requires PASEO_HUB_WEBHOOK_HMAC_ENABLED.",
    );
  }

  const organizations = readSigningOrganizations(env);
  const keyring = readSigningKeyring(env);
  const activeKeyId = env["PASEO_HUB_WEBHOOK_HMAC_ACTIVE_KEY_ID"];
  if (
    (activeKeyId !== undefined && !keyring.has(activeKeyId)) ||
    (enabled && activeKeyId === undefined)
  ) {
    throw new Error("PASEO_HUB_WEBHOOK_HMAC_ACTIVE_KEY_ID must select a configured key.");
  }
  return {
    enabled,
    githubEnabled,
    organizationIds: new Set<string>(organizations),
    keyring,
    activeKeyId,
  };
}

function readSigningOrganizations(env: Readonly<Record<string, string | undefined>>): string[] {
  const organizationsName = "PASEO_HUB_WEBHOOK_HMAC_ORGANIZATION_IDS";
  const organizations = parseSetting(env[organizationsName], organizationsName, []);
  if (
    !Array.isArray(organizations) ||
    !organizations.every(isOrganizationId) ||
    new Set(organizations).size !== organizations.length
  ) {
    throw new Error(`${organizationsName} must be a JSON array of distinct organization ids.`);
  }
  return organizations;
}

function isOrganizationId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id);
}

function readSigningKeyring(
  env: Readonly<Record<string, string | undefined>>,
): Map<string, Buffer> {
  const ringName = "PASEO_HUB_WEBHOOK_HMAC_KEYRING";
  const ring = parseSetting(env[ringName], ringName, {});
  if (ring === null || typeof ring !== "object" || Array.isArray(ring)) {
    throw new Error(`${ringName} must be a JSON object.`);
  }
  const keyring = new Map<string, Buffer>();
  const entries = Object.entries(ring);
  if (entries.length > 2) throw new Error(`${ringName} supports at most two online keys.`);
  for (const [id, value] of entries) {
    const key = readSigningKey(id, value, ringName);
    keyring.set(id, key);
  }
  return keyring;
}

function readSigningKey(id: string, value: unknown, ringName: string): Buffer {
  const key = typeof value === "string" ? Buffer.from(value, "base64") : null;
  if (!KEY_ID.test(id) || key?.length !== 32 || key.toString("base64") !== value) {
    throw new Error(`${ringName} requires key ids and canonical base64 32-byte keys.`);
  }
  return key;
}

function flag(env: Readonly<Record<string, string | undefined>>, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${name} must be true or false.`);
}

function parseSetting(value: string | undefined, name: string, fallback: unknown): unknown {
  if (value === undefined) return fallback;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`${name} must contain valid JSON.`);
  }
}

interface SigningSecretOptions {
  master: Buffer;
  masterKeyId: string;
  salt: string;
  organizationId: string;
  apiKeyId: string;
  versionId: string;
}

export function deriveSigningSecret({
  master,
  masterKeyId,
  salt,
  organizationId,
  apiKeyId,
  versionId,
}: SigningSecretOptions): string {
  const decoded = Buffer.from(salt, "base64url");
  if (master.length !== 32 || decoded.length !== 32 || decoded.toString("base64url") !== salt) {
    throw new Error("Invalid webhook signing material");
  }
  const info = JSON.stringify([
    "paseo.webhook.secret",
    1,
    masterKeyId,
    organizationId,
    apiKeyId,
    versionId,
  ]);
  const bytes = new Uint8Array(hkdfSync("sha256", master, decoded, info, 32));
  try {
    return "paseo_whsec_" + Buffer.from(bytes.buffer).toString("base64url");
  } finally {
    bytes.fill(0);
  }
}

export interface SignatureScheme {
  readonly profile: SignatureProfile;
  /** The header a `hmac_sha256_hex` or `shared_token` key reads. */
  readonly header: string | null;
  readonly prefix: string | null;
}

/** What a request claims, read before its body. */
export interface SignatureClaim {
  /** The sender's signed delivery id. Without one a delivery is known by its body. */
  readonly deliveryId?: string;
  matches(secret: string, body: Uint8Array): boolean;
}

const TIMESTAMP_TOLERANCE_SECONDS = 300;
const MAX_SIGNATURES = 16;
const HEX_DIGEST = /^[0-9a-f]{64}$/u;

/** Both slots are always compared, so timing does not say whether a key is rotating. */
export function verifySignature(
  claim: SignatureClaim,
  body: Uint8Array,
  current: string,
  previous?: string,
): "current" | "previous" | undefined {
  const currentMatches = claim.matches(current, body);
  const previousMatches = claim.matches(previous ?? dummySecret, body);
  if (currentMatches) return "current";
  if (previous !== undefined && previousMatches) return "previous";
  return undefined;
}

// https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
function githubClaim(headers: Headers): SignatureClaim | undefined {
  const value = headers.get("x-hub-signature-256");
  if (value?.startsWith("sha256=") !== true) return undefined;
  const signatures = hexSignatures([value.slice("sha256=".length)]);
  return signatures && { matches: (secret, body) => anyMatches(signatures, hmac(secret, body)) };
}

// Sentry: https://docs.sentry.io/integrations/integration-platform/webhooks/
// Gitea: https://docs.gitea.com/usage/webhooks
// Bitbucket: https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/
// Linear: https://linear.app/docs/api/webhooks
// PagerDuty sends one `v1=` value per active secret, comma separated:
// https://developer.pagerduty.com/docs/verifying-signatures
function hexClaim(scheme: SignatureScheme, headers: Headers): SignatureClaim | undefined {
  const value = scheme.header === null ? null : headers.get(scheme.header);
  if (value === null) return undefined;
  const prefix = scheme.prefix ?? "";
  const signatures = hexSignatures(
    value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.startsWith(prefix))
      .map((part) => part.slice(prefix.length)),
  );
  return signatures && { matches: (secret, body) => anyMatches(signatures, hmac(secret, body)) };
}

// GitLab's secret token: https://docs.gitlab.com/user/project/integrations/webhooks/
function tokenClaim(scheme: SignatureScheme, headers: Headers): SignatureClaim | undefined {
  const value = scheme.header === null ? null : headers.get(scheme.header);
  if (value === null || value === "" || value.length > 512) return undefined;
  const claimed = sha256(value);
  return { matches: (secret) => timingSafeEqual(sha256(secret), claimed) };
}

// https://docs.stripe.com/webhooks#verify-manually
// The whole `whsec_...` string is the key, and the timestamp is signed with the body.
function stripeClaim(headers: Headers, now: Date): SignatureClaim | undefined {
  const fields = (headers.get("stripe-signature") ?? "").split(",").map((field) => field.trim());
  const timestamp = fields.find((field) => field.startsWith("t="))?.slice(2);
  if (timestamp === undefined || !isRecent(timestamp, now)) return undefined;
  const signatures = hexSignatures(
    fields.filter((field) => field.startsWith("v1=")).map((field) => field.slice(3)),
  );
  return (
    signatures && {
      matches: (secret, body) => anyMatches(signatures, hmac(secret, `${timestamp}.`, body)),
    }
  );
}

// https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
// GitLab's signing token signs the same way.
function standardWebhooksClaim(headers: Headers, now: Date): SignatureClaim | undefined {
  const id = headers.get("webhook-id") ?? "";
  const timestamp = headers.get("webhook-timestamp") ?? "";
  if (!/^[\x21-\x7e]{1,256}$/u.test(id) || !isRecent(timestamp, now)) return undefined;
  const signatures = (headers.get("webhook-signature") ?? "")
    .split(" ")
    .filter((part) => /^v1,[A-Za-z0-9+/]{43}=$/u.test(part))
    .slice(0, MAX_SIGNATURES)
    .map((part) => Buffer.from(part.slice(3), "base64"));
  if (signatures.length === 0) return undefined;
  return {
    deliveryId: id,
    matches: (secret, body) => {
      // A secret that is not base64 (the dummy slot) still costs one comparison.
      const key = standardWebhooksKey(secret) ?? Buffer.from(dummySecret);
      return anyMatches(signatures, hmac(key, `${id}.${timestamp}.`, body));
    },
  };
}

type ClaimReader = (
  scheme: SignatureScheme,
  headers: Headers,
  now: Date,
) => SignatureClaim | undefined;

const CLAIM_READERS: Record<SignatureProfile, ClaimReader> = {
  github_sha256: (_scheme, headers) => githubClaim(headers),
  hmac_sha256_hex: hexClaim,
  shared_token: tokenClaim,
  stripe: (_scheme, headers, now) => stripeClaim(headers, now),
  standard_webhooks: (_scheme, headers, now) => standardWebhooksClaim(headers, now),
};

/**
 * Reads the signature headers of one profile. `undefined` covers a missing header, a malformed
 * one and a timestamp outside the window alike, so a sender learns nothing from the refusal.
 */
export function readSignatureClaim(
  scheme: SignatureScheme,
  headers: Headers,
  now: Date,
): SignatureClaim | undefined {
  return CLAIM_READERS[scheme.profile](scheme, headers, now);
}

function isRecent(timestamp: string, now: Date): boolean {
  if (!/^\d{1,12}$/u.test(timestamp)) return false;
  return Math.abs(now.getTime() / 1000 - Number(timestamp)) <= TIMESTAMP_TOLERANCE_SECONDS;
}

function hexSignatures(values: readonly string[]): Buffer[] | undefined {
  const signatures = values
    .filter((value) => HEX_DIGEST.test(value))
    .slice(0, MAX_SIGNATURES)
    .map((value) => Buffer.from(value, "hex"));
  return signatures.length === 0 ? undefined : signatures;
}

function anyMatches(signatures: readonly Buffer[], expected: Buffer): boolean {
  return signatures.map((signature) => timingSafeEqual(signature, expected)).includes(true);
}

function hmac(key: string | Uint8Array, ...parts: (string | Uint8Array)[]): Buffer {
  const digest = createHmac("sha256", key);
  for (const part of parts) digest.update(part);
  return digest.digest();
}

function sha256(value: string | Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

/** How a signed delivery is remembered: the sender's signed id, or else the raw body. */
export function signedDelivery(
  profile: SignatureProfile,
  claim: SignatureClaim,
  body: Uint8Array,
): { digest: string; deliveryKey: string } {
  if (claim.deliveryId !== undefined) {
    const digest = sha256(claim.deliveryId).toString("hex");
    return { digest, deliveryKey: `webhook-id-sha256:${digest}` };
  }
  const digest = sha256(body).toString("hex");
  const scheme = profile === "github_sha256" ? "github-sha256" : "signed-sha256";
  return { digest, deliveryKey: `${scheme}:${digest}` };
}
