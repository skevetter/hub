import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import {
  daemonLink,
  daemonLoginCommand,
  DaemonHandoffView,
  organizationHomeRoute,
  type DaemonLink,
} from "./handoff.js";
import type { BrowserDaemon, BrowserDaemonList } from "./functions.js";

const NOOP = (): void => {};

function daemon(overrides: Partial<BrowserDaemon> = {}): BrowserDaemon {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    slug: "workshop",
    status: "active",
    presence: "connected",
    connectedAt: "2026-01-01T00:00:00.000Z",
    daemonVersion: null,
    lastCloseCode: null,
    lastCloseReason: null,
    lastSeenAt: "2026-01-01T00:00:00.000Z",
    registeredAt: "2026-01-01T00:00:00.000Z",
    permissions: ["hub.execute"],
    maxAgents: null,
    agents: 0,
    ...overrides,
  };
}

function listing(daemons: readonly BrowserDaemon[]): BrowserDaemonList {
  return { daemons: [...daemons], canManage: true };
}

function markup(
  link: DaemonLink,
  { stalled = false, command = "paseo hub login http://localhost:4173" } = {},
): string {
  return renderToStaticMarkup(
    <DaemonHandoffView
      link={link}
      stalled={stalled}
      command={command}
      onRetry={NOOP}
      onContinue={NOOP}
    />,
  );
}

describe("the daemon login command", () => {
  it("names the address the operator is looking at, exactly", () => {
    assert.equal(
      daemonLoginCommand("http://localhost:4173"),
      "paseo hub login http://localhost:4173",
    );
    assert.equal(
      daemonLoginCommand("https://hub.internal.example:8443"),
      "paseo hub login https://hub.internal.example:8443",
    );
  });

  it("omits the argument only on the Hub the CLI already defaults to", () => {
    assert.equal(daemonLoginCommand("https://hub.paseo.sh"), "paseo hub login");
    // A look-alike is still somebody else's Hub and has to be named.
    assert.equal(
      daemonLoginCommand("https://hub.paseo.sh.example.com"),
      "paseo hub login https://hub.paseo.sh.example.com",
    );
  });
});

describe("where onboarding ends", () => {
  it("opens the organization's trigger list", () => {
    assert.equal(organizationHomeRoute("paseo-hub-1a2b3c4d"), "/o/paseo-hub-1a2b3c4d/home");
  });
});

describe("what the operator is waiting on", () => {
  it("waits while the organization has no connected daemon", () => {
    assert.deepEqual(daemonLink({ status: "pending", error: null, data: undefined }), {
      state: "checking",
    });
    assert.deepEqual(daemonLink({ status: "success", error: null, data: listing([]) }), {
      state: "waiting",
    });
  });

  it("counts only a live daemon this organization still has", () => {
    assert.deepEqual(
      daemonLink({
        status: "success",
        error: null,
        data: listing([daemon({ presence: "offline", connectedAt: null })]),
      }),
      { state: "waiting" },
    );
    assert.deepEqual(
      daemonLink({
        status: "success",
        error: null,
        data: listing([daemon({ status: "revoked" })]),
      }),
      { state: "waiting" },
    );
    assert.deepEqual(
      daemonLink({ status: "success", error: null, data: listing([daemon({ slug: "laptop" })]) }),
      { state: "linked", slug: "laptop", canRunAgents: true },
    );
  });

  it("prefers a connected daemon that can run agents, and says when none can", () => {
    const bare = daemon({ slug: "bare", permissions: [] });
    assert.deepEqual(
      daemonLink({
        status: "success",
        error: null,
        data: listing([bare, daemon({ slug: "capable" })]),
      }),
      { state: "linked", slug: "capable", canRunAgents: true },
    );
    assert.deepEqual(daemonLink({ status: "success", error: null, data: listing([bare]) }), {
      state: "linked",
      slug: "bare",
      canRunAgents: false,
    });
  });

  it("reports a refused check with the server's own words, and a lost one in its own", () => {
    assert.deepEqual(
      daemonLink({
        status: "error",
        data: undefined,
        error: "Your session has expired.",
      }),
      { state: "failed", message: "Your session has expired." },
    );
    const lost = daemonLink({ status: "error", error: null, data: undefined });
    assert.equal(lost.state, "failed");
    assert.match(lost.state === "failed" ? lost.message : "", /connection/u);
  });
});

describe("the daemon handoff screen", () => {
  it("gives the operator one command and one way to skip", () => {
    const screen = markup({ state: "waiting" });

    assert.match(screen, /Connect a daemon/u);
    assert.ok(screen.includes("paseo hub login http://localhost:4173"));
    assert.match(screen, /Waiting for a daemon to connect/u);
    assert.match(screen, /Do this later/u);
    assert.match(screen, /starter workflow/u);
  });

  it("says it is still looking before the first answer arrives", () => {
    const screen = markup({ state: "checking" });

    assert.match(screen, /Checking for daemons/u);
    assert.doesNotMatch(screen, /Waiting for a daemon/u);
  });

  it("offers another check when one fails, without taking the command away", () => {
    const screen = markup({ state: "failed", message: "Hub did not answer." });

    assert.match(screen, /Hub couldn&#x27;t check for daemons/u);
    assert.match(screen, /Hub did not answer\./u);
    assert.match(screen, /Try again/u);
    assert.ok(screen.includes("paseo hub login http://localhost:4173"));
    // A failed check is not a reason to strand the operator here.
    assert.match(screen, /Do this later/u);
  });

  it("names the daemon that connected and moves on", () => {
    const screen = markup({ state: "linked", slug: "workshop", canRunAgents: true });

    assert.match(screen, /Daemon connected/u);
    assert.match(screen, /workshop is connected to this Hub/u);
    assert.match(screen, /Continue/u);
    // Nothing left to run: the command would only invite a second login.
    assert.ok(!screen.includes("paseo hub login"));
    assert.doesNotMatch(screen, /can&#x27;t run agents|hub\.execute/u);
  });

  it("gives the grant command when the connected daemon cannot run agents yet", () => {
    const screen = markup({ state: "linked", slug: "workshop", canRunAgents: false });

    assert.match(screen, /workshop is connected, but it can&#x27;t run agents yet/u);
    assert.ok(screen.includes("paseo hub permissions grant hub.execute"));
    assert.match(screen, /Continue/u);
  });

  it("drops the grant command on the poll after the grant is run", () => {
    const screenFor = (permissions: string[]) =>
      markup(
        daemonLink({
          status: "success",
          error: null,
          data: listing([daemon({ slug: "workshop", permissions })]),
        }),
      );

    assert.ok(screenFor([]).includes("paseo hub permissions grant hub.execute"));
    const granted = screenFor(["hub.execute"]);
    assert.ok(!granted.includes("paseo hub permissions grant"));
    assert.match(granted, /workshop is connected to this Hub/u);
  });

  it("lists what to check only once the wait has run long", () => {
    assert.doesNotMatch(markup({ state: "waiting" }), /Still waiting/u);
    const screen = markup({ state: "waiting" }, { stalled: true });

    assert.match(screen, /Still waiting\? Check that/u);
    assert.match(screen, /CLI is installed/u);
    assert.match(screen, /href="https:\/\/paseo\.sh\/docs\/hub\/daemons"/u);
    assert.match(
      screen,
      /Daemon setup guide<span class="sr-only"> \(opens in a new tab\)<\/span>/u,
    );
    assert.ok(screen.includes("paseo hub login http://localhost:4173"));
    assert.match(screen, /Do this later/u);
  });

  it("keeps the checks off a failed check and a connected daemon", () => {
    assert.doesNotMatch(
      markup({ state: "failed", message: "Hub did not answer." }, { stalled: true }),
      /Still waiting/u,
    );
    assert.doesNotMatch(
      markup({ state: "linked", slug: "workshop", canRunAgents: true }, { stalled: true }),
      /Still waiting/u,
    );
  });
});
