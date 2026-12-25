import { jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "../db/schema.js";

/**
 * A key for request and MCP server headers. The value is encrypted with a secret the database
 * does not hold, and sealed to the organization and hosts beside it.
 */
export const storedKeys = pgTable(
  "stored_keys",
  {
    id: uuid().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text().notNull(),
    hosts: jsonb().$type<string[]>().notNull(),
    sealedValue: text("sealed_value").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("stored_keys_organization_name_unique").on(table.organizationId, table.name),
  ],
);
