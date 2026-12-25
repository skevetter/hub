import { sql } from "drizzle-orm";
import { integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { projects } from "../db/schema.js";

/**
 * A trigger that `limits.consecutive_failures` stopped. A pause holds while it is not resumed and
 * the configuration it was made under is still the active one, so saving the trigger ends it.
 */
export const triggerPauses = pgTable(
  "trigger_pauses",
  {
    id: uuid().defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    triggerName: text("trigger_name").notNull(),
    configurationRevisionId: uuid("configuration_revision_id").notNull(),
    /** How many runs in a row did not finish. */
    failures: integer().notNull(),
    pausedAt: timestamp("paused_at", { withTimezone: true }).notNull(),
    resumedAt: timestamp("resumed_at", { withTimezone: true }),
    resumedBy: text("resumed_by"),
  },
  (table) => [
    uniqueIndex("trigger_pauses_open_unique")
      .on(table.projectId, table.triggerName)
      .where(sql`${table.resumedAt} is null`),
  ],
);
