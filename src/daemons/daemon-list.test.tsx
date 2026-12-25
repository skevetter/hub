import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, it, vi } from "vitest";
import { ConnectAnotherDaemon, DaemonDevice, DaemonFigures, DaemonResults } from "./daemon-list.js";
import type { BrowserDaemon } from "./functions.js";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => (
    <a href="/o/acme/sessions/profiles">{children}</a>
  ),
}));

const daemon: BrowserDaemon = {
  id: "4e0b6391-8ff2-4c7e-b94c-f0ba48e4a11a",
  slug: "build-studio",
  status: "active",
  presence: "connected",
  connectedAt: "2026-11-20T19:00:00.000Z",
  daemonVersion: "0.18.1",
  lastCloseCode: null,
  lastCloseReason: null,
  lastSeenAt: "2026-11-20T18:00:00.000Z",
  registeredAt: "2026-11-20T18:00:00.000Z",
  permissions: ["hub.execute"],
  maxAgents: null,
  agents: 0,
};

const providers = { labels: ["Claude", "Codex"], message: null };
const profiles = { names: [{ id: "one", name: "Review" }], message: null };
const offline: BrowserDaemon = { ...daemon, presence: "offline" };
const revoked: BrowserDaemon = { ...daemon, status: "revoked" };
const connectedOnly: BrowserDaemon = { ...daemon, permissions: [] };

const fleet = [daemon, offline, connectedOnly, revoked];
const onlyRevoked = [revoked];

afterEach(() => vi.unstubAllGlobals());

it("shows the recorded close on an offline daemon card only", () => {
  const closed: BrowserDaemon = {
    ...offline,
    lastCloseCode: 1006,
    lastCloseReason: "peer",
  };
  const render = (value: BrowserDaemon) =>
    renderToStaticMarkup(
      <DaemonDevice daemon={value} organizationSlug="acme" providers={providers} />,
    );
  assert.match(render(closed), /Disconnected: connection lost \(code 1006\)/u);
  assert.doesNotMatch(render({ ...closed, presence: "connected" }), /Disconnected/u);
});

it("renders connected provider labels, permission wording, and linked profile names", () => {
  const markup = renderToStaticMarkup(
    <DaemonDevice
      daemon={daemon}
      organizationSlug="acme"
      providers={providers}
      profiles={profiles}
    />,
  );
  assert.match(markup, />Connected</u);
  assert.match(markup, /Connected <time dateTime="2026-11-20T19:00:00.000Z"/u);
  assert.match(markup, /Paseo 0\.18\.1/u);
  assert.match(markup, /Claude, Codex/u);
  assert.match(markup, /Can run Hub automations/u);
  assert.match(markup, /href="\/o\/acme\/sessions\/profiles"[^>]*>Review<\/a>/u);
  assert.doesNotMatch(markup, /permissions grant/u);
});

it("explains why an offline device has no provider list", () => {
  const markup = renderToStaticMarkup(<DaemonDevice daemon={offline} organizationSlug="acme" />);
  assert.match(markup, />Offline</u);
  assert.match(markup, /Providers are available when this daemon connects/u);
  assert.doesNotMatch(markup, /Session profiles/u);
});

it("keeps the revoked state visible", () => {
  const markup = renderToStaticMarkup(<DaemonDevice daemon={revoked} organizationSlug="acme" />);
  assert.match(markup, />Revoked</u);
  assert.doesNotMatch(markup, /Can run Hub automations|permissions grant/u);
});

it("offers the grant command for a connected-only daemon while providers load", () => {
  const markup = renderToStaticMarkup(
    <DaemonDevice daemon={connectedOnly} organizationSlug="acme" />,
  );
  assert.match(markup, /Loading providers/u);
  assert.match(markup, /Connected only: Hub cannot start agents here/u);
  assert.match(markup, /paseo hub permissions grant hub\.execute/u);
  assert.match(markup, /aria-label="Copy grant command"/u);
});

it("wraps the grant command between words so no word is cut in a narrow column", () => {
  const markup = renderToStaticMarkup(
    <DaemonDevice daemon={connectedOnly} organizationSlug="acme" />,
  );
  assert.match(markup, /class="[^"]*wrap-anywhere[^"]*">paseo hub permissions grant/u);
});

it("keeps the login command reachable once a daemon is connected", () => {
  vi.stubGlobal("window", { location: { origin: "https://hub.example.test" } });
  const markup = renderToStaticMarkup(<ConnectAnotherDaemon />);
  assert.match(markup, /<h2[^>]*>Connect another daemon<\/h2>/u);
  assert.match(markup, /paseo hub login https:\/\/hub\.example\.test/u);
  assert.match(markup, /https:\/\/paseo\.sh\/docs\/hub\/daemons/u);
  assert.match(
    markup,
    /How to connect a daemon<span class="sr-only"> \(opens in a new tab\)<\/span>/u,
  );
});

it("offers the host-specific login command and docs when no daemons exist", () => {
  vi.stubGlobal("window", { location: { origin: "https://hub.example.test" } });
  const markup = renderToStaticMarkup(<DaemonResults hasDaemons={false} onClear={vi.fn()} />);
  assert.match(markup, /No daemons connected/u);
  assert.match(markup, /paseo hub login https:\/\/hub\.example\.test/u);
  assert.match(markup, /https:\/\/paseo\.sh\/docs\/hub\/daemons/u);
  assert.doesNotMatch(markup, /No daemons match/u);
});

it("offers to clear filters when no daemons match", () => {
  const markup = renderToStaticMarkup(<DaemonResults hasDaemons onClear={vi.fn()} />);
  assert.match(markup, /No daemons match/u);
  assert.match(markup, /<button[^>]*>Clear filters<\/button>/u);
  assert.doesNotMatch(markup, /No daemons connected/u);
});

it("counts connected daemons and the ones that need a check, leaving revoked ones out", () => {
  const markup = renderToStaticMarkup(<DaemonFigures daemons={fleet} />);
  assert.match(markup, />2<\/span><span[^>]*>connected</u);
  assert.match(markup, />2<\/span><span[^>]*>to check</u);
  assert.match(markup, /1 offline, 1 connected but cannot run agents/u);
  assert.match(markup, /Of 3 enrolled/u);
  assert.equal(renderToStaticMarkup(<DaemonFigures daemons={onlyRevoked} />), "");
});
