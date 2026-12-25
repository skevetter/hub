import type { QueryHandle, QueryRow } from "../db/runtime/index.js";

export async function saveProvidedSecret(
  database: QueryHandle,
  key: { organizationId: string; apiKeyId: string; ciphertext: string },
): Promise<void> {
  await database.query(
    `insert into webhook_provided_secrets (api_key_id, organization_id, ciphertext)
     values ($1, $2, $3)
     on conflict (api_key_id)
     do update set ciphertext = excluded.ciphertext, created_at = now()`,
    [key.apiKeyId, key.organizationId, key.ciphertext],
  );
}

export async function findProvidedSecret(
  database: QueryHandle,
  apiKeyId: string,
): Promise<string | undefined> {
  const { rows } = await database.query<QueryRow & { ciphertext: string }>(
    "select ciphertext from webhook_provided_secrets where api_key_id = $1",
    [apiKeyId],
  );
  return rows[0]?.ciphertext;
}

export async function removeProvidedSecret(database: QueryHandle, apiKeyId: string): Promise<void> {
  await database.query("delete from webhook_provided_secrets where api_key_id = $1", [apiKeyId]);
}

/** A build without this table revokes a key and leaves its row behind. */
export async function removeRevokedProvidedSecrets(database: QueryHandle): Promise<void> {
  await database.query(
    `delete from webhook_provided_secrets as provided
     using organization_api_keys as key
     where key.id = provided.api_key_id and key.revoked_at is not null`,
  );
}
