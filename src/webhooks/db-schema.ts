import { foreignKey, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizationApiKeys } from "../db/schema.js";

/**
 * A signing secret the sender made. It is encrypted with the stored-keys secret, which the
 * database does not hold, and sealed to the organization and key beside it.
 */
export const webhookProvidedSecrets = pgTable(
  "webhook_provided_secrets",
  {
    apiKeyId: uuid("api_key_id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    ciphertext: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: "webhook_provided_secrets_parent_fk",
      columns: [table.organizationId, table.apiKeyId],
      foreignColumns: [organizationApiKeys.organizationId, organizationApiKeys.id],
    }).onDelete("cascade"),
  ],
);
