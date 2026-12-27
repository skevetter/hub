import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TriggerReadPanel } from "./read-view.js";

const state = vi.hoisted(() => ({
  result: undefined as
    | undefined
    | { status: "ok"; data: { runId: string } }
    | { status: "error"; error: { message: string; runId?: string } },
  trigger: {
    id: "t1",
    name: "Test",
    enabled: true,
    runsScript: false,
    description: "Description",
    manual: true,
    manualOnly: true,
    noCallers: false,
    event: "manual.run",
    provider: "manual",
    updatedAt: "2026-01-01T00:00:00Z",
    blockers: [] as string[],
    concurrency: null as null | { limit: number; whenFull: "queue" | "skip"; group?: string },
    target: null as null | { daemon: string; cwd: string },
    runNow: null as
      | null
      | { eligible: true }
      | {
          eligible: false;
          reason:
            | "actor_forbidden"
            | "invalid_input"
            | "trigger_filters_rejected"
            | "trigger_not_found";
        },
  },
  canManage: true,
  seeded: [] as { key: unknown; data: unknown }[],
  removed: [] as unknown[],
  queryOptions: undefined as undefined | { queryKey: unknown; queryFn: () => Promise<unknown> },
  loaded: undefined as unknown,
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ isPending: false, isError: false, data: state.result, mutate: () => {} }),
  useQueryClient: () => ({
    invalidateQueries: () => {},
    setQueryData: (key: unknown, data: unknown) => state.seeded.push({ key, data }),
    removeQueries: (filter: unknown) => state.removed.push(filter),
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  useLocation: () => undefined,
  useNavigate: () => () => {},
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: () => async () => state.loaded }));
vi.mock("./functions.js", () => ({
  runManualTrigger: () => {},
  startTriggerTest: () => {},
  triggerReadSnapshot: () => {},
  triggerTestEvents: () => {},
}));
vi.mock("../navigation/crumb-label-context.js", () => ({ useCrumbLabel: () => {} }));
vi.mock("../queries/index.js", () => ({
  useSnapshotQuery: (options: { queryKey: unknown; queryFn: () => Promise<unknown> }) => ({
    ...Object.assign(state, { queryOptions: options }),
    status: "success",
    data: { triggers: [state.trigger], canManage: state.canManage },
  }),
}));
vi.mock("./read-runs.js", () => ({
  RunLink: ({ children }: { children: React.ReactNode }) => <a href="/runs/run1">{children}</a>,
  TriggerReadRuns: () => null,
  triggerReadRunsKey: () => [],
}));
vi.mock("./delete-trigger.js", () => ({
  useDeleteTrigger: () => ({ failure: null }),
  DeleteTriggerButton: () => null,
}));
vi.mock("./toggle-trigger.js", () => ({
  useToggleTrigger: () => ({ failure: null }),
  ToggleTriggerButton: () => <button type="button">Toggle trigger</button>,
  ToggleTriggerFailure: () => null,
}));
vi.mock("./read-history.js", () => ({ TriggerHistory: () => null }));
vi.mock("./turned-away.js", () => ({ TriggerTurnedAway: () => null }));
vi.mock("./read-steps.js", () => ({ TriggerReadSteps: () => null }));
vi.mock("./read-invocation.js", () => ({ TriggerInvocation: () => null }));
vi.mock("../alerts/trigger-alerts.js", () => ({ TriggerAlerts: () => null }));
vi.mock("../limits/trigger-limits.js", () => ({
  TriggerLimits: () => null,
  TriggerPauseAlert: () => null,
}));
vi.mock("./configuration/describe.js", () => ({
  triggerEventClause: () => "an event arrives",
}));

function renderTrigger() {
  return renderToStaticMarkup(<TriggerReadPanel organizationSlug="acme" triggerId="t1" />);
}

describe("trigger read run action", () => {
  beforeEach(() => {
    state.result = undefined;
    state.trigger.blockers = [];
    state.trigger.runNow = { eligible: true };
    Object.assign(state.trigger, {
      manual: true,
      manualOnly: true,
      noCallers: false,
      concurrency: null,
      runsScript: false,
      description: "Description",
      target: null,
    });
    state.canManage = true;
    state.seeded = [];
    state.removed = [];
    state.loaded = undefined;
  });

  it("leaves the editor to load its own snapshot, even after a manager's read", async () => {
    renderTrigger();
    state.loaded = { status: "ok", data: { canManage: true, triggers: [state.trigger] } };
    await state.queryOptions?.queryFn();
    expect(state.seeded).toStrictEqual([]);
    expect(state.removed).toStrictEqual([]);
  });

  it("drops the manager's cached snapshots once a read says the viewer cannot manage", async () => {
    renderTrigger();
    state.loaded = { status: "ok", data: { canManage: false, triggers: [state.trigger] } };
    await state.queryOptions?.queryFn();
    expect(state.seeded).toStrictEqual([]);
    expect(state.removed).toHaveLength(1);
    expect(state.removed[0]).toMatchObject({ queryKey: ["triggers", "acme"] });
  });

  it.each([
    [{ enabled: false }, "Run now is unavailable because this trigger is off. Turn it on first."],
    [
      { enabled: true, runNow: { eligible: false, reason: "key_actor_required" } },
      "Add your email to the allowed users to run it here.",
    ],
    [
      { enabled: true, noCallers: true },
      "Run now is unavailable because no one is allowed to run this trigger. Add allowed users in Edit.",
    ],
    [
      { enabled: true, runNow: null },
      "Run now is unavailable because Hub could not check whether you can run this trigger. Reload the page to try again.",
    ],
    [
      { enabled: true, runNow: { eligible: false, reason: "actor_forbidden" } },
      "Run now is unavailable because this trigger doesn't allow your account.",
    ],
    [
      { enabled: true, runNow: { eligible: false, reason: "invalid_input" } },
      "Run now sends no input, and this trigger has a required input with no default.",
    ],
    [
      { enabled: true, runNow: { eligible: false, reason: "trigger_filters_rejected" } },
      "This trigger's input filters reject a run that sends no input.",
    ],
    [
      { enabled: true, runNow: { eligible: false, reason: "trigger_not_found" } },
      "Run now is unavailable because Hub cannot find this trigger's manual event in its active configuration.",
    ],
  ])("shows and associates the reason in both layouts", (trigger, reason) => {
    Object.assign(state.trigger, trigger);
    const html = renderTrigger();
    expect(html.split(reason.replaceAll("'", "&#x27;"))).toHaveLength(3);
    expect(html).toContain('aria-describedby="run-reason-desktop"');
    expect(html).toContain('aria-describedby="run-reason-phone"');
    expect(html).toContain('id="run-reason-desktop"');
    expect(html).toContain('id="run-reason-phone"');
    expect(
      html.match(/<button[^>]*disabled=""[^>]*aria-describedby="run-reason-(?:desktop|phone)"/gu),
    ).toHaveLength(2);
  });

  it("offers no Run now, and no excuse for one, when only an event starts the trigger", () => {
    Object.assign(state.trigger, { enabled: true, manual: false, manualOnly: false });
    expect(renderTrigger()).not.toContain("Run now");
  });

  it("labels a trigger whose event a member cannot see as configured, not manual", () => {
    Object.assign(state.trigger, { event: "configured.event", provider: "configured" });
    state.canManage = false;
    const html = renderTrigger();
    expect(html).toContain("Configured event");
    expect(html).not.toContain("Manual");
  });

  it("keeps a migrated workflow with conversion blockers On with Run now enabled when the server allows it", () => {
    Object.assign(state.trigger, {
      enabled: true,
      blockers: ["trigger has multiple steps", "run is conditional"],
      runNow: { eligible: true },
    });
    const html = renderTrigger();
    expect(html).not.toContain("Blocked");
    expect(html).not.toContain("Run now is unavailable");
    expect(html.match(/<button[^>]*disabled=""[^>]*>Run now<\/button>/gu)).toBeNull();
  });

  it("marks a trigger with no allowed callers as blocked without a form draft", () => {
    Object.assign(state.trigger, { enabled: true, noCallers: true });
    expect(renderTrigger()).toContain("Blocked");
  });

  it("keeps a trigger with another event On while Run now explains the empty audience", () => {
    Object.assign(state.trigger, { enabled: true, noCallers: true, manualOnly: false });
    const html = renderTrigger();
    expect(html).not.toContain("Blocked");
    expect(html).toContain("Run now is unavailable because no one is allowed to run this trigger.");
    expect(html.match(/<button[^>]*disabled=""[^>]*>Run now<\/button>/gu)).toHaveLength(2);
  });

  it("shows no reason for an enabled manual trigger", () => {
    Object.assign(state.trigger, { enabled: true });
    const html = renderTrigger();
    expect(html).not.toContain("Run now is unavailable");
    expect(html).not.toContain("aria-describedby");
    const buttons = html.match(/<button\b[^>]*>Run now<\/button>/gu);
    expect(buttons).toHaveLength(2);
    expect(buttons?.every((button) => !/\sdisabled(?:[=>\s])/u.test(button))).toBe(true);
  });

  it("keeps a started run link beside the unavailable reason", () => {
    Object.assign(state.trigger, { enabled: false });
    state.result = { status: "ok", data: { runId: "run1" } };
    const html = renderTrigger();
    expect(html.split("Run now is unavailable because this trigger is off.")).toHaveLength(3);
    expect(html.split('Run started. <a href="/runs/run1">View run</a>')).toHaveLength(3);
  });

  it("keeps a run error beside the unavailable reason", () => {
    Object.assign(state.trigger, { enabled: false });
    state.result = { status: "error", error: { message: "Run failed." } };
    const html = renderTrigger();
    expect(html.split("Run now is unavailable because this trigger is off.")).toHaveLength(3);
    expect(html.split("Run failed.")).toHaveLength(3);
  });

  it("raises a refusal as an alert that links the run Hub refused", () => {
    state.result = {
      status: "error",
      error: { message: "Not started: deploy is paused", runId: "run1" },
    };
    const html = renderTrigger();
    expect(html).toContain('role="alert"');
    expect(html).toContain("Run not started");
    expect(html).toContain('<a href="/runs/run1">View the refused run</a>');
  });

  it("shows the daemon and working directory from the summary, not from a draft", () => {
    Object.assign(state.trigger, { target: { daemon: "build-box", cwd: "/work" } });
    const html = renderTrigger();
    expect(html).toContain("build-box");
    expect(html).toContain("/work");
  });

  it("lists the conversion blockers for a manager only", () => {
    Object.assign(state.trigger, { enabled: true });
    state.trigger.blockers = ["trigger has multiple steps"];
    expect(renderTrigger()).toContain("Conversion blockers");
    state.trigger.blockers = [];
    expect(renderTrigger()).not.toContain("Conversion blockers");
  });
});
