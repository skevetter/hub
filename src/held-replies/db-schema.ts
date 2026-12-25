import { foreignKey, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { triggerRuns } from "../db/schema.js";

/** What a test run would have sent to the event's source, had its replies not been held back. */
export const heldReplies = pgTable(
  "held_replies",
  {
    id: uuid().defaultRandom().primaryKey(),
    organizationId: text("organization_id").notNull(),
    triggerRunId: uuid("trigger_run_id").notNull(),
    kind: text().$type<"reply" | "reaction" | "failure_report" | "progress">().notNull(),
    /** Names what would have been sent, so a retried delivery is recorded once. */
    dedupeKey: text("dedupe_key").notNull(),
    destination: text().notNull(),
    body: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.triggerRunId, table.organizationId],
      foreignColumns: [triggerRuns.id, triggerRuns.organizationId],
      name: "held_replies_run_organization_fk",
    }).onDelete("cascade"),
    uniqueIndex("held_replies_run_dedupe_unique").on(table.triggerRunId, table.dedupeKey),
  ],
);
