import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { triggerRuns } from "../db/schema.js";

/**
 * The worktree Hub made for one run, written before the daemon is asked for it, so a lost reply or
 * a restart can never leave a directory Hub does not know about.
 */
export const runWorkspaces = pgTable("run_workspaces", {
  triggerRunId: uuid("trigger_run_id")
    .primaryKey()
    .references(() => triggerRuns.id, { onDelete: "cascade" }),
  organizationId: text("organization_id").notNull(),
  daemonId: uuid("daemon_id").notNull(),
  /** Chosen by Hub, so the workspace can be archived even when no reply named its path. */
  workspaceId: text("workspace_id").notNull(),
  /** The checkout the worktree was made from. */
  repository: text().notNull(),
  base: text().notNull(),
  branch: text().notNull(),
  path: text(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  /** Set once the worktree's setup commands have finished. */
  readyAt: timestamp("ready_at", { withTimezone: true }),
  /** Set when the run ended and its trigger keeps the directory. */
  keptAt: timestamp("kept_at", { withTimezone: true }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
});
