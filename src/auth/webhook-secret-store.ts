import { randomBytes, randomUUID } from "node:crypto";
import type { z } from "zod";
import type {
  DatabaseRuntime,
  QueryHandle,
  QueryRow,
  QueryResult,
  TransactionHandle,
} from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { withApiKeySerialization } from "../db/api-key-serialization.js";
import type { KeyCipher } from "../stored-keys/cipher.js";
import { findProvidedSecret, saveProvidedSecret } from "../webhooks/store.js";
import type {
  replaceProvidedSecretSchema,
  retireSigningSecretSchema,
  rotateSigningSecretSchema,
  SecretSource,
  SignatureProfile,
  WebhookSigningAuthentication,
  WebhookSigningSummary,
} from "./api-key-contract.js";
import { standardWebhooksKey } from "./api-key-contract.js";
import {
  deriveSigningSecret,
  readWebhookSigningSettings,
  verifySignature,
  type SignatureClaim,
  type SignatureScheme,
  type WebhookSigningSettings,
} from "./webhook-signatures.js";
import type { OperationAuthorization } from "./api-keys.js";

interface SigningKey extends QueryRow {
  id: string;
  organization_id: string;
  webhook_target_trigger_id: string;
  actor: string;
  allowed_triggers: [string];
  webhook_signature_profile: SignatureProfile;
  webhook_signature_header: string | null;
  webhook_signature_prefix: string | null;
  webhook_secret_source: SecretSource | null;
}

interface VersionRow extends QueryRow {
  slot: "current" | "previous";
  version_id: string;
  master_key_id: string;
  salt: string;
  accept_until: Date | null;
  eligible: boolean;
}

export type WebhookSigner = OperationAuthorization & { targetTriggerId: string };
export type SigningAvailability = "enabled" | "disabled" | "unavailable";
export type SigningVerification =
  | { status: "unauthorized" }
  | { status: "authorized"; signer: WebhookSigner; matchedSlot: "current" | "previous" };

export interface RevealedSigningSecret {
  signingSecret: string;
  authentication: WebhookSigningSummary;
}

export interface CreatedSigningKey {
  /** Absent when the sender provided the secret: Hub never shows that one again. */
  signingSecret?: string;
  authentication: WebhookSigningSummary;
}

export class SigningRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const keyColumns = `id, organization_id, webhook_target_trigger_id, actor, allowed_triggers,
  webhook_signature_profile, webhook_signature_header, webhook_signature_prefix,
  webhook_secret_source`;
const signedKey = "webhook_auth_mode = 'hmac' and revoked_at is null";
/** Keys whose secret Hub derives. A provided secret has no versions. */
const generatedKey = "coalesce(webhook_secret_source, 'generated') = 'generated'";

const secretColumns = `secret.slot, secret.version_id, secret.master_key_id, secret.salt, secret.accept_until,
  (secret.accept_until is null or secret.accept_until > clock_timestamp()) as eligible`;
const secretJoin = `left join organization_webhook_secrets secret on secret.api_key_id = keys.id
  and secret.organization_id = keys.organization_id`;

export class WebhookSecretStore {
  private healthy = true;

  constructor(
    private readonly database: DatabaseRuntime,
    private readonly locks: Locks,
    private readonly settings: WebhookSigningSettings = readWebhookSigningSettings({}),
    private readonly cipher?: KeyCipher,
  ) {}

  /** A provided secret is stored encrypted, so it needs the operator's secrets key. */
  get providedSecretsAvailable(): boolean {
    return this.cipher !== undefined;
  }

  availability(organizationId?: string): SigningAvailability {
    if (
      !this.settings.enabled ||
      !this.settings.githubEnabled ||
      this.settings.organizationIds.size === 0 ||
      (organizationId !== undefined && !this.settings.organizationIds.has(organizationId))
    ) {
      return "disabled";
    }
    return this.healthy ? "enabled" : "unavailable";
  }

  requireAvailable(organizationId: string): void {
    const state = this.availability(organizationId);
    if (state === "disabled")
      throw new SigningRequestError(403, "signature_authentication_disabled");
    if (state === "unavailable") throw unavailable();
  }

  async checkReadiness(): Promise<void> {
    if (this.availability() === "disabled") return;
    let after: string | null = null;
    while (true) {
      const result: QueryResult<SigningKey & Partial<VersionRow>> = await this.database.query(
        `with keys as (
           select ${keyColumns} from organization_api_keys
           where ${signedKey} and ${generatedKey} and organization_id = any($1::text[])
             and ($2::uuid is null or id > $2) order by id limit 100
         )
         select keys.*, ${secretColumns} from keys ${secretJoin} order by keys.id`,
        [[...this.settings.organizationIds], after],
      );
      const batch = new Map<string, { key: SigningKey; slots: VersionRow[] }>();
      for (const key of result.rows) {
        let entry = batch.get(key.id);
        if (entry === undefined) {
          entry = { key, slots: [] };
          batch.set(key.id, entry);
        }
        if (hasVersion(key)) entry.slots.push(key);
      }
      for (const { key, slots } of batch.values()) this.secrets(key, slots);
      const last = result.rows.at(-1);
      if (last === undefined || batch.size < 100) return;
      after = last.id;
    }
  }

  async findSigner(
    id: string,
  ): Promise<{ signer: WebhookSigner; scheme: SignatureScheme } | undefined> {
    const key = await this.findKey(this.database, id);
    if (key === undefined) return undefined;
    return {
      signer: signer(key),
      scheme: {
        profile: key.webhook_signature_profile,
        header: key.webhook_signature_header,
        prefix: key.webhook_signature_prefix,
      },
    };
  }

  async verify(id: string, claim: SignatureClaim, bytes: Uint8Array): Promise<SigningVerification> {
    const result = await this.database.query<SigningKey & Partial<VersionRow>>(
      `select keys.id, keys.organization_id, keys.webhook_target_trigger_id, keys.actor,
              keys.allowed_triggers, keys.webhook_signature_profile,
              keys.webhook_signature_header, keys.webhook_signature_prefix,
              keys.webhook_secret_source, ${secretColumns}
       from organization_api_keys keys ${secretJoin}
       where keys.id = $1 and keys.organization_id = any($2::text[]) and ${signedKey}`,
      [id, [...this.settings.organizationIds]],
    );
    const key = result.rows[0];
    if (key === undefined || this.availability(key.organization_id) === "disabled") {
      return { status: "unauthorized" };
    }
    this.requireAvailable(key.organization_id);
    const [current, previous] =
      key.webhook_secret_source === "provided"
        ? [await this.providedSecret(key)]
        : this.secrets(key, result.rows.filter(hasVersion));
    const matchedSlot = verifySignature(claim, bytes, current, previous);
    return matchedSlot === undefined
      ? { status: "unauthorized" }
      : { status: "authorized", signer: signer(key), matchedSlot };
  }

  /** The key's row must already exist in `transaction`. */
  async create(
    transaction: TransactionHandle,
    organizationId: string,
    id: string,
    authentication: WebhookSigningAuthentication,
  ): Promise<CreatedSigningKey> {
    this.requireAvailable(organizationId);
    const source = authentication.secretSource ?? "generated";
    const summary: WebhookSigningSummary = {
      mode: "hmac",
      profile: authentication.profile,
      targetTriggerId: authentication.targetTriggerId,
      header: authentication.header ?? null,
      prefix: authentication.prefix ?? null,
      secretSource: source,
      currentVersionId: null,
      previousVersionId: null,
      previousAcceptUntil: null,
    };
    if (source === "provided") {
      await this.storeProvided(transaction, organizationId, id, authentication.secret ?? "");
      return { authentication: summary };
    }
    const { versionId, signingSecret } = await this.createCurrent(transaction, organizationId, id);
    return { signingSecret, authentication: { ...summary, currentVersionId: versionId } };
  }

  /** The old secret stops at once: the sender decides how the two overlap. */
  replaceProvided(
    transaction: TransactionHandle,
    organizationId: string,
    input: z.infer<typeof replaceProvidedSecretSchema>,
  ): Promise<void> {
    return this.change(transaction, organizationId, input.id, async (key) => {
      if (key.webhook_secret_source !== "provided") throw notThisKind();
      if (
        key.webhook_signature_profile === "standard_webhooks" &&
        standardWebhooksKey(input.secret) === undefined
      ) {
        throw new SigningRequestError(400, "invalid_request");
      }
      await this.storeProvided(transaction, organizationId, key.id, input.secret);
    });
  }

  requireProvidedSecrets(): void {
    if (this.cipher === undefined) throw new SigningRequestError(403, "stored_keys_off");
  }

  private async storeProvided(
    transaction: TransactionHandle,
    organizationId: string,
    apiKeyId: string,
    secret: string,
  ): Promise<void> {
    this.requireProvidedSecrets();
    const ciphertext = this.cipher?.seal(secret, sealContext(organizationId, apiKeyId));
    if (ciphertext === undefined) throw unavailable();
    await saveProvidedSecret(transaction, { organizationId, apiKeyId, ciphertext });
  }

  /** A secret that cannot be opened fails its own key and leaves signing healthy. */
  private async providedSecret(key: SigningKey): Promise<string> {
    const sealed = await findProvidedSecret(this.database, key.id);
    if (sealed === undefined || this.cipher === undefined) throw unavailable();
    try {
      return this.cipher.open(sealed, sealContext(key.organization_id, key.id));
    } catch {
      throw unavailable();
    }
  }

  private async createCurrent(
    transaction: TransactionHandle,
    organizationId: string,
    id: string,
  ): Promise<{ versionId: string; signingSecret: string }> {
    const masterKeyId = this.settings.activeKeyId;
    const master = masterKeyId === undefined ? undefined : this.settings.keyring.get(masterKeyId);
    if (masterKeyId === undefined || master === undefined) throw unavailable();
    const versionId = randomUUID();
    const salt = randomBytes(32).toString("base64url");
    const signingSecret = deriveSigningSecret({
      master,
      masterKeyId,
      salt,
      organizationId,
      apiKeyId: id,
      versionId,
    });
    await transaction.query(
      `insert into organization_webhook_secrets
         (organization_id, api_key_id, slot, version_id, master_key_id, salt)
       values ($1, $2, 'current', $3, $4, $5)`,
      [organizationId, id, versionId, masterKeyId, salt],
    );
    return { versionId, signingSecret };
  }

  rotate(
    transaction: TransactionHandle,
    organizationId: string,
    input: z.infer<typeof rotateSigningSecretSchema>,
  ): Promise<RevealedSigningSecret> {
    return this.change(transaction, organizationId, input.id, async (key, slots) => {
      if (key.webhook_secret_source === "provided") throw notThisKind();
      const current = slots.find(({ slot }) => slot === "current");
      const previous = slots.find(({ slot, eligible }) => slot === "previous" && eligible);
      if (current?.version_id !== input.expectedCurrentVersionId) throw staleVersion();
      if (previous !== undefined) throw new SigningRequestError(409, "rotation_in_progress");
      await transaction.query(
        `delete from organization_webhook_secrets
         where api_key_id = $1 and (slot = 'previous' or $2::integer = 0)`,
        [key.id, input.overlapSeconds],
      );
      const moved = await transaction.query<Pick<VersionRow, "accept_until">>(
        `update organization_webhook_secrets
         set slot = 'previous', accept_until = clock_timestamp() + $2::integer * interval '1 second'
         where api_key_id = $1 and slot = 'current' returning accept_until`,
        [key.id, input.overlapSeconds],
      );
      const next = await this.createCurrent(transaction, organizationId, key.id);
      const deadline = moved.rows[0]?.accept_until ?? null;
      return {
        signingSecret: next.signingSecret,
        authentication: {
          mode: "hmac",
          profile: key.webhook_signature_profile,
          targetTriggerId: key.webhook_target_trigger_id,
          header: key.webhook_signature_header,
          prefix: key.webhook_signature_prefix,
          secretSource: "generated",
          currentVersionId: next.versionId,
          previousVersionId: deadline === null ? null : current.version_id,
          previousAcceptUntil: deadline?.toISOString() ?? null,
        },
      };
    });
  }

  retire(
    transaction: TransactionHandle,
    organizationId: string,
    input: z.infer<typeof retireSigningSecretSchema>,
  ): Promise<void> {
    return this.change(transaction, organizationId, input.id, async (key) => {
      const result = await transaction.query(
        `delete from organization_webhook_secrets
         where api_key_id = $1 and slot = 'previous' and version_id = $2`,
        [key.id, input.expectedPreviousVersionId],
      );
      if (result.rowCount !== 1) throw staleVersion();
    });
  }

  /** The caller must already hold this key's queue from before it opened `transaction`. */
  private async change<T>(
    transaction: TransactionHandle,
    organizationId: string,
    id: string,
    operation: (key: SigningKey, slots: VersionRow[]) => Promise<T>,
  ): Promise<T> {
    this.requireAvailable(organizationId);
    return withApiKeySerialization(id, async () => {
      await this.locks.withTxLock(transaction, id);
      const result = await transaction.query<SigningKey>(
        `select ${keyColumns} from organization_api_keys
         where id = $1 and organization_id = $2 and ${signedKey} for update`,
        [id, organizationId],
      );
      const key = result.rows[0];
      if (key === undefined) throw new SigningRequestError(404, "api_key_unavailable");
      return operation(key, await versions(transaction, key.id));
    });
  }

  private async findKey(database: QueryHandle, id: string): Promise<SigningKey | undefined> {
    const result = await database.query<SigningKey>(
      `select ${keyColumns} from organization_api_keys
       where id = $1 and organization_id = any($2::text[]) and ${signedKey}`,
      [id, [...this.settings.organizationIds]],
    );
    return result.rows[0];
  }

  private secrets(key: SigningKey, slots: VersionRow[]): [string, string?] {
    try {
      const current = slots.find(({ slot }) => slot === "current");
      if (current === undefined) throw unavailable();
      const previous = slots.find(({ slot, eligible }) => slot === "previous" && eligible);
      const derive = (version: VersionRow) => {
        const master = this.settings.keyring.get(version.master_key_id);
        if (master === undefined) throw unavailable();
        return deriveSigningSecret({
          master,
          masterKeyId: version.master_key_id,
          salt: version.salt,
          organizationId: key.organization_id,
          apiKeyId: key.id,
          versionId: version.version_id,
        });
      };
      return previous === undefined ? [derive(current)] : [derive(current), derive(previous)];
    } catch {
      this.healthy = false;
      throw unavailable();
    }
  }
}

async function versions(database: QueryHandle, id: string): Promise<VersionRow[]> {
  const rows = await database.query<VersionRow>(
    `select slot, version_id, master_key_id, salt, accept_until,
            (accept_until is null or accept_until > clock_timestamp()) as eligible
     from organization_webhook_secrets where api_key_id = $1`,
    [id],
  );
  return rows.rows;
}

function hasVersion(row: SigningKey & Partial<VersionRow>): row is SigningKey & VersionRow {
  return row.slot === "current" || row.slot === "previous";
}

function signer(key: SigningKey): WebhookSigner {
  return {
    kind: "apiKey",
    credentialId: key.id,
    organizationId: key.organization_id,
    scopes: ["events:send"],
    actor: key.actor,
    allowedTriggers: key.allowed_triggers,
    targetTriggerId: key.webhook_target_trigger_id,
  };
}

/** A value only opens for the organization and key it was saved for. */
function sealContext(organizationId: string, apiKeyId: string): string {
  return JSON.stringify(["webhook-secret", organizationId, apiKeyId]);
}

function notThisKind(): SigningRequestError {
  return new SigningRequestError(409, "secret_source_mismatch");
}

function unavailable(): SigningRequestError {
  return new SigningRequestError(503, "authentication_unavailable");
}

function staleVersion(): SigningRequestError {
  return new SigningRequestError(409, "signing_version_changed");
}
