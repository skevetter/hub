import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { organizations, organizationTriggers } from "../db/schema.js";

/** Where an organization's alerts go. No row means alerts are off. */
export const alertSettings = pgTable("alert_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  destination: jsonb().notNull(),
  enabledAt: timestamp("enabled_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  /** One message a day saying what the Hub did. The next one is due at `summaryNextAt`. */
  summaryEnabled: boolean("summary_enabled").default(false).notNull(),
  summaryTime: text("summary_time"),
  summaryTimezone: text("summary_timezone"),
  summaryNextAt: timestamp("summary_next_at", { withTimezone: true }),
});

/** A trigger that does not follow the organization. A null destination sends nothing for it. */
export const triggerAlertSettings = pgTable(
  "trigger_alert_settings",
  {
    triggerId: uuid("trigger_id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    destination: jsonb(),
    enabledAt: timestamp("enabled_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.triggerId, table.organizationId],
      foreignColumns: [organizationTriggers.id, organizationTriggers.organizationId],
      name: "trigger_alert_settings_trigger_organization_fk",
    }).onDelete("cascade"),
  ],
);

export const alertDeliveries = pgTable(
  "alert_deliveries",
  {
    id: uuid().defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Names what happened, so one failure or outage is queued once. */
    dedupeKey: text("dedupe_key").notNull(),
    kind: text()
      .$type<
        | "run_failed"
        | "run_timed_out"
        | "run_needs_permission"
        | "run_needs_approval"
        | "daemon_offline"
        | "trigger_paused"
        | "trigger_limit_reached"
        | "daily_summary"
      >()
      .notNull(),
    subjectId: uuid("subject_id").notNull(),
    triggerId: uuid("trigger_id"),
    name: text().notNull(),
    /** The facts of a daily summary, read when it was queued. */
    payload: jsonb(),
    attempts: integer().notNull().default(0),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    abandonedAt: timestamp("abandoned_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("alert_deliveries_organization_dedupe_unique").on(
      table.organizationId,
      table.dedupeKey,
    ),
    index("alert_deliveries_pending_idx")
      .on(table.createdAt, table.id)
      .where(sql`${table.deliveredAt} is null and ${table.abandonedAt} is null`),
    index("alert_deliveries_organization_attempted_idx").on(
      table.organizationId,
      table.attemptedAt,
    ),
  ],
);
