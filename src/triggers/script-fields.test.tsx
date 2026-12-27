import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { newStepFormValue, type TriggerFormValue } from "./configuration/editor.js";
import { ProgressMessageField } from "./editor/event-card.js";
import { describeUnprojectedEditor } from "./editor/state.js";
import { StepActionField, StepScriptFields } from "./step-fields.js";
import { triggerSecondaryLine } from "./script-fields.js";
import { StepBody } from "./steps-section.js";

const form: TriggerFormValue = {
  name: "deploy",
  enabled: true,
  event: "manual.run",
  connection: "",
  allowedUsers: "alice",
  qualifiers: {},
  daemon: "devbox",
  cwd: "/workspace/webapp",
  runMaxRuntime: "",
  steps: [
    newStepFormValue({ action: "script", maxRuntime: "10m", script: 'echo "$HUB_EVENT_JSON"\n' }),
  ],
};

const promptForm: TriggerFormValue = { ...form, steps: [newStepFormValue()] };
const noop = () => undefined;
const place = { errors: {}, onChange: noop, index: 0 };

describe("trigger progress message field", () => {
  it.each(["github.push", "manual.run", "schedule.tick", "discord.mention"] as const)(
    "hides the control on %s",
    (event) => {
      const markup = renderToStaticMarkup(
        <ProgressMessageField event={event} checked={false} hubEnabled onChange={noop} />,
      );
      assert.equal(markup, "");
    },
  );

  it.each(["github.notification", "slack.mention", "linear.comment_created"] as const)(
    "shows the checkbox and its visibility copy on %s",
    (event) => {
      const markup = renderToStaticMarkup(
        <ProgressMessageField event={event} checked hubEnabled onChange={noop} />,
      );
      assert.match(markup, /type="checkbox"[^>]*checked=""/u);
      assert.match(markup, /Post live progress at the source/u);
      assert.match(
        markup,
        /Anyone who can see the source can read the message\. It shows only run status, counts, and durations/u,
      );
      assert.match(markup, /never includes agent output/u);
      assert.doesNotMatch(markup, /turned off/u);
    },
  );

  it("explains when the Hub switch is off and still allows authors to opt in", () => {
    const markup = renderToStaticMarkup(
      <ProgressMessageField
        event="slack.mention"
        checked={false}
        hubEnabled={false}
        onChange={noop}
      />,
    );
    assert.match(markup, /This Hub has progress messages turned off/u);
    assert.match(markup, /type="checkbox"/u);
    assert.doesNotMatch(markup, /(?:disabled|checked)=""/u);
  });
});

describe("trigger action choice", () => {
  it("offers Prompt and Script, with Script chosen for a script trigger", () => {
    const markup = renderToStaticMarkup(<StepActionField form={form} {...place} />);
    assert.match(markup, /Action/u);
    assert.match(markup, /Prompt/u);
    assert.match(markup, /Script/u);
    assert.match(markup, /role="radio"[^>]*aria-checked="true"[^>]*>(?:(?!<\/button>).)*Script/su);
    assert.doesNotMatch(
      markup,
      /role="radio"[^>]*aria-checked="true"[^>]*>(?:(?!<\/button>).)*Prompt/su,
    );
  });

  it("chooses Prompt for a prompt trigger", () => {
    const markup = renderToStaticMarkup(<StepActionField form={promptForm} {...place} />);
    assert.match(markup, /role="radio"[^>]*aria-checked="true"[^>]*>(?:(?!<\/button>).)*Prompt/su);
  });

  it("changes only the chosen step and preserves the others", () => {
    const second = newStepFormValue({ id: "later", prompt: "Keep this" });
    const original = { ...promptForm, steps: [...promptForm.steps, second] };
    let updated: TriggerFormValue | undefined;
    const control = StepActionField({
      form: original,
      errors: {},
      index: 1,
      onChange: (value) => (updated = value),
    });
    control.props.onChange("script");
    assert.equal(updated?.steps[1]?.action, "script");
    assert.equal(updated?.steps[1]?.id, "later");
    assert.equal(updated?.steps[1]?.prompt, "Keep this");
    assert.equal(updated?.steps[0], original.steps[0]);
    assert.equal(original.steps[1]?.action, "prompt");
  });
});

describe("script fields", () => {
  const render = (errors = {}) =>
    renderToStaticMarkup(
      <StepScriptFields form={form} errors={errors} onChange={noop} index={0} />,
    );

  it("shows the script in a monospace textarea", () => {
    const markup = render();
    assert.match(markup, /<textarea[^>]*name="script"/u);
    assert.match(markup, /font-mono text-xs/u);
    assert.ok(markup.includes("echo &quot;$HUB_EVENT_JSON&quot;"));
    assert.match(markup, /HUB_EVENT_JSON environment variable/u);
    assert.match(markup, /required/u);
  });

  it("notes whose user runs it, where, and which permissions Hub needs", () => {
    const markup = render();
    assert.match(markup, /runs as the daemon(&#x27;|')s user/u);
    assert.match(markup, /open project in\s+Paseo/u);
    assert.match(markup, /workspace\.read and workspace\.write permissions on the daemon/u);
  });

  it("marks the script field with its error", () => {
    const markup = render({ "steps.0.script": "Script is required." });
    assert.match(markup, /aria-invalid="true"/u);
    assert.match(markup, /Script is required\./u);
  });

  it("uses no weight, uppercase, or tracking utilities", () => {
    const markup = render() + renderToStaticMarkup(<StepActionField form={form} {...place} />);
    assert.doesNotMatch(markup, /font-(medium|semibold|bold)|uppercase|tracking-/u);
  });
});

const requestFields = {
  ...place,
  form: {
    ...form,
    steps: [
      newStepFormValue({
        action: "request",
        githubConnection: "acme",
        githubRepositories: "acme/app",
        githubDuration: "30s",
      }),
    ],
  },
  connections: [{ id: "c1", slug: "acme", provider: "github" as const, label: "Acme" }],
  providerCatalog: {
    entries: [],
    error: undefined,
    loading: false,
    refresh: () => {
      throw new Error("unused");
    },
  },
};

describe("request fields", () => {
  it("shows the GitHub scope and explains when the request token ends", () => {
    const markup = renderToStaticMarkup(<StepBody {...requestFields} hasDaemon />);
    assert.match(markup, /GitHub access/u);
    assert.match(markup, /named in the request headers/u);
    assert.match(markup, /value="acme\/app"/u);
    assert.match(markup, /name="githubDuration"[^>]*value="30s"/u);
    assert.match(markup, /revokes the token after the request/u);
    assert.doesNotMatch(markup, /GH_TOKEN/u);
  });
});

describe("trigger list line", () => {
  it("shows Script with a terminal glyph in place of the agent", () => {
    const markup = renderToStaticMarkup(
      <>{triggerSecondaryLine({ action: { kind: "script" } })}</>,
    );
    assert.match(markup, /<svg[^>]*lucide-square-terminal/u);
    assert.match(markup, /Script/u);
  });

  it("still shows the agent for a prompt trigger", () => {
    assert.equal(
      triggerSecondaryLine({ action: { kind: "agent", agent: "codex/gpt-5.4" } }),
      "codex/gpt-5.4",
    );
    assert.equal(triggerSecondaryLine({ action: { kind: "advanced" } }), "Advanced YAML");
    assert.equal(triggerSecondaryLine({ action: { kind: "legacy" } }), "Legacy YAML");
  });
});

describe("the summary of a form that has no YAML yet", () => {
  it("names the daemon, not a host", () => {
    assert.match(describeUnprojectedEditor(form, ""), /run a script on daemon devbox\.$/u);
    assert.match(
      describeUnprojectedEditor({ ...promptForm, daemon: "" }, ""),
      /on the selected daemon\.$/u,
    );
  });
});
