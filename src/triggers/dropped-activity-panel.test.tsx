import assert from "node:assert/strict";
import type * as Router from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vitest";
import { DataTable } from "../components/app/data-table.js";
import type { DroppedEventRow } from "../db/types.js";
import { DroppedEvent, reviewTarget } from "./dropped-activity-panel.js";

const view = vi.hoisted(() => ({ canManage: true }));

vi.mock("../projects/context.js", () => ({
  useRouteTenant: () => ({ capabilities: { manageResources: view.canManage } }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof Router>()),
  Link: ({
    to,
    params,
    children,
  }: {
    to: string;
    params: Record<string, string>;
    children: ReactNode;
  }) => <a href={to.replace(/\$(\w+)/gu, (_, key: string) => params[key] ?? "")}>{children}</a>,
}));

// A cell finds its column through the table around it, so the row is drawn inside one.
const columns = Array.from({ length: 6 }, (_, index) => ({ header: `Column ${String(index)}` }));
const empty = { title: "None" };

const event: DroppedEventRow = {
  id: "event",
  receivedAt: "2026-12-01T00:00:00.000Z",
  provider: "github",
  source: "github.issue_comment",
  workspaceOrRepo: "example/workspace",
  reason: "trigger_filters_rejected",
  triggerId: "trigger-1",
};

describe("the review link on a dropped event", () => {
  it("renders the review link for each capability", () => {
    for (const canManage of [true, false]) {
      view.canManage = canManage;
      const markup = renderToStaticMarkup(
        <DataTable label="Dropped events" columns={columns} empty={empty} isEmpty={false}>
          <DroppedEvent event={event} organizationSlug="acme" />
        </DataTable>,
      );
      const path = canManage ? "/o/acme/triggers/trigger-1/edit" : "/o/acme/triggers/trigger-1";
      // The row draws its guidance twice, for narrow and wide screens.
      const links = markup.match(/href="[^"]*"/gu) ?? [];
      assert.ok(links.length > 0 && links.every((link) => link === `href="${path}"`));
      assert.ok(markup.includes(`href="${path}">Review trigger filters</a>`));
    }
  });

  it("opens the editor for someone who can save the trigger", () => {
    assert.equal(
      reviewTarget("acme", event, true).to,
      "/o/$organizationSlug/triggers/$triggerId/edit",
    );
  });

  it("stops a member at the read view", () => {
    assert.equal(reviewTarget("acme", event, false).to, "/o/$organizationSlug/triggers/$triggerId");
  });

  it("opens the trigger list for an event that no trigger handled", () => {
    const unbound = { ...event, triggerId: null };
    assert.equal(reviewTarget("acme", unbound, true).to, "/o/$organizationSlug/triggers");
    assert.equal(reviewTarget("acme", unbound, false).to, "/o/$organizationSlug/triggers");
  });
});
