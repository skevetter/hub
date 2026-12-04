import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vitest";
import type * as ReactQuery from "@tanstack/react-query";
import type * as ReactStart from "@tanstack/react-start";
import type * as Queries from "../queries/index.js";
import { TriggerReadSteps, TriggerStepsSection } from "./read-steps.js";
import type { TriggerStepsView } from "./step-view.js";

const query = vi.hoisted(() => ({
  result: { status: "pending" } as Record<string, unknown>,
  options: undefined as
    | {
        queryKey: unknown[];
        withholdAfterRefusal?: boolean;
        queryFn: (context: { signal: AbortSignal }) => unknown;
      }
    | undefined,
  load: vi.fn<(input: { data: unknown; signal: AbortSignal }) => unknown>(),
}));

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactQuery>()),
  useQueryClient: () => ({}),
}));
vi.mock("@tanstack/react-start", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactStart>()),
  useServerFn: () => query.load,
}));
vi.mock("../queries/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Queries>()),
  useSnapshotQuery: (options: NonNullable<typeof query.options>) => {
    query.options = options;
    return query.result;
  },
}));

const three: TriggerStepsView = {
  status: "ready",
  daemon: "build-box",
  cwd: "/work",
  steps: [
    { id: "plan", kind: "agent", condition: null, agent: "codex/gpt-5", text: "Plan <it>" },
    {
      id: "build",
      kind: "agent",
      condition: "steps.plan.outputs.ready",
      agent: "claude",
      text: "Build",
    },
    { id: "check", kind: "script", condition: null, agent: null, text: "npm test" },
  ],
};

const plainText = (html: string) => html.replace(/<[^>]*>/gu, "");

const single: TriggerStepsView = { ...three, steps: three.steps.slice(0, 1) };

describe("trigger steps section", () => {
  it("lists every step in order with its host, condition and text", () => {
    const html = renderToStaticMarkup(<TriggerStepsSection view={three} />);
    assert.equal(plainText(html).includes("Run in order on build-box in /work."), true);
    const order = ["plan", "build", "check"].map((id) => html.indexOf(`>${id}<`));
    assert.ok(order.every((at, index) => at > 0 && (index === 0 || at > (order[index - 1] ?? 0))));
    assert.match(html, /Runs only if <span class="font-mono">steps\.plan\.outputs\.ready<\/span>/u);
    assert.match(html, /codex\/gpt-5/u);
    assert.match(html, />Script</u);
    assert.match(html, /npm test/u);
  });

  it("escapes prompt text", () => {
    const html = renderToStaticMarkup(<TriggerStepsSection view={three} />);
    assert.match(html, /Plan &lt;it&gt;/u);
    assert.doesNotMatch(html, /Plan <it>/u);
  });

  it("says Runs, not Run in order, for one step", () => {
    const html = renderToStaticMarkup(<TriggerStepsSection view={single} />);
    assert.equal(plainText(html).includes("Runs on build-box in /work."), true);
  });

  it.each([null, { status: "unavailable" } as const])("renders nothing for %j", (view) => {
    assert.equal(renderToStaticMarkup(<TriggerStepsSection view={view} />), "");
  });

  it("shows a retry in its own section when the steps read fails", () => {
    query.result = { status: "error", error: "Hub is down", refetch: () => {} };
    const html = renderToStaticMarkup(
      <TriggerReadSteps organizationSlug="acme" triggerId="t1" canManage />,
    );
    const positions = [
      html.indexOf(">Steps</h2>"),
      html.indexOf("Steps unavailable"),
      html.indexOf("Hub is down"),
      html.indexOf(">Try again<"),
      html.indexOf("</section>"),
    ];
    assert.ok(positions.every((at, index) => at > 0 && at > (positions[index - 1] ?? -1)));
  });

  it("asks for the full steps as a manager and withholds them after a refusal", () => {
    query.result = { status: "pending" };
    renderToStaticMarkup(<TriggerReadSteps organizationSlug="acme" triggerId="t1" canManage />);
    assert.deepEqual(query.options?.queryKey, ["triggers", "acme", "steps", "t1", "manager"]);
    assert.equal(query.options?.withholdAfterRefusal, true);
    void query.options?.queryFn({ signal: new AbortController().signal });
    assert.deepEqual(query.load.mock.calls.at(-1)?.[0]?.data, {
      organizationSlug: "acme",
      triggerId: "t1",
    });
  });

  it("passes the query's abort signal and asks for the redacted steps as a member", () => {
    query.result = { status: "pending" };
    renderToStaticMarkup(
      <TriggerReadSteps organizationSlug="acme" triggerId="t1" canManage={false} />,
    );
    assert.deepEqual(query.options?.queryKey, ["triggers", "acme", "steps", "t1", "member"]);
    const signal = new AbortController().signal;
    void query.options?.queryFn({ signal });
    const [call] = query.load.mock.calls.at(-1) ?? [];
    assert.deepEqual(call?.data, { organizationSlug: "acme", triggerId: "t1", redacted: true });
    assert.strictEqual(call?.signal, signal);
  });
});
