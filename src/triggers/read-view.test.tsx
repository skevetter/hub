import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TriggerReadPanel } from "./read-view.js";

const state = vi.hoisted(() => ({
  result: undefined as
    | undefined
    | { status: "ok"; data: { runId: string } }
    | { status: "error"; error: { message: string } },
  trigger: {
    id: "t1",
    name: "Test",
    enabled: true,
    runsScript: false,
    yaml: "manual",
    event: "manual.run",
    provider: "manual",
    updatedAt: "2026-01-01T00:00:00Z",
    blockers: [] as string[],
    draft: null as null | { manualNoCallers: boolean; daemon: string; cwd: string },
  },
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ isPending: false, isError: false, data: state.result, mutate: () => {} }),
  useQueryClient: () => ({ invalidateQueries: () => {} }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  useLocation: () => undefined,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: () => () => {} }));
vi.mock("./functions.js", () => ({ runManualTrigger: () => {}, triggerEditorSnapshot: () => {} }));
vi.mock("../navigation/crumb-label-context.js", () => ({ useCrumbLabel: () => {} }));
vi.mock("../queries/index.js", () => ({
  useSnapshotQuery: () => ({
    status: "success",
    data: { triggers: [state.trigger], canManage: true },
  }),
}));
vi.mock("./read-runs.js", () => ({
  RunLink: ({ children }: { children: React.ReactNode }) => <a href="/runs/run1">{children}</a>,
  TriggerReadRuns: () => null,
  triggerReadRunsKey: () => [],
}));
vi.mock("./read-steps.js", () => ({ TriggerReadSteps: () => null }));
vi.mock("./read-invocation.js", () => ({
  TriggerInvocation: () => null,
  canInvokeManually: (yaml: string) => yaml === "manual",
}));
vi.mock("./configuration/describe.js", () => ({
  describeTriggerYaml: () => "Description",
  triggerEventClause: () => "an event arrives",
}));

function renderTrigger() {
  return renderToStaticMarkup(<TriggerReadPanel organizationSlug="acme" triggerId="t1" />);
}

describe("trigger read run action", () => {
  beforeEach(() => {
    state.result = undefined;
    state.trigger.blockers = [];
  });
  it.each([
    [
      { enabled: false, yaml: "manual", runsScript: false, draft: null },
      "Run now is unavailable because this trigger is off. Turn it on from Edit.",
    ],
    [
      { enabled: true, yaml: "event", runsScript: false, draft: null },
      "Run now is only for triggers with a manual event. This one starts when its configured event arrives.",
    ],
    [
      {
        enabled: true,
        yaml: "manual",
        runsScript: true,
        draft: null,
      },
      "Run now is unavailable for a trigger that runs a script. Start it from the API with a key bound to an allowed actor.",
    ],
    [
      {
        enabled: true,
        yaml: "manual",
        runsScript: false,
        draft: { manualNoCallers: true, daemon: "box", cwd: "/" },
      },
      "Run now is unavailable because no one is allowed to run this trigger. Add allowed users in Edit.",
    ],
    [
      {
        enabled: true,
        yaml: "manual",
        runsScript: false,
        draft: null,
        blockers: ["trigger has multiple steps", "run is conditional"],
      },
      "Run now is unavailable because this trigger is blocked: trigger has multiple steps.",
    ],
  ])("shows and associates the reason in both layouts", (trigger, reason) => {
    Object.assign(state.trigger, trigger);
    const html = renderTrigger();
    expect(html.split(reason)).toHaveLength(3);
    expect(html).toContain('aria-describedby="run-reason-desktop"');
    expect(html).toContain('aria-describedby="run-reason-phone"');
    expect(html).toContain('id="run-reason-desktop"');
    expect(html).toContain('id="run-reason-phone"');
    expect(
      html.match(/<button[^>]*disabled=""[^>]*aria-describedby="run-reason-(?:desktop|phone)"/gu),
    ).toHaveLength(2);
  });

  it("shows no reason for an enabled manual trigger", () => {
    Object.assign(state.trigger, { enabled: true, yaml: "manual", runsScript: false, draft: null });
    const html = renderTrigger();
    expect(html).not.toContain("Run now is unavailable");
    expect(html).not.toContain("aria-describedby");
    const buttons = html.match(/<button\b[^>]*>Run now<\/button>/gu);
    expect(buttons).toHaveLength(2);
    expect(buttons?.every((button) => !/\sdisabled(?:[=>\s])/u.test(button))).toBe(true);
  });

  it("keeps a started run link beside the unavailable reason", () => {
    Object.assign(state.trigger, {
      enabled: false,
      yaml: "manual",
      runsScript: false,
      draft: null,
    });
    state.result = { status: "ok", data: { runId: "run1" } };
    const html = renderTrigger();
    expect(html.split("Run now is unavailable because this trigger is off.")).toHaveLength(3);
    expect(html.split('Run started. <a href="/runs/run1">View run</a>')).toHaveLength(3);
  });

  it("keeps a run error beside the unavailable reason", () => {
    Object.assign(state.trigger, {
      enabled: false,
      yaml: "manual",
      runsScript: false,
      draft: null,
    });
    state.result = { status: "error", error: { message: "Run failed." } };
    const html = renderTrigger();
    expect(html.split("Run now is unavailable because this trigger is off.")).toHaveLength(3);
    expect(html.split("Run failed.")).toHaveLength(3);
  });
});
