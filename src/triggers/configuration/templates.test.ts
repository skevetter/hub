import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  changeTriggerEvent,
  mergeTriggerForm,
  newStepFormValue,
  triggerFormErrors,
  type TriggerFormValue,
} from "./editor.js";
import {
  applyTriggerTemplate,
  applyWorkflowTemplate,
  missingTemplateProvider,
  TRIGGER_TEMPLATES,
  WORKFLOW_TEMPLATES,
  type TemplateContext,
} from "./templates.js";

const CONTEXT: TemplateContext = {
  storedKeys: [],
  connections: [{ provider: "github", slug: "acme-github" }],
  timezone: "America/Chicago",
};

const BLANK: TriggerFormValue = {
  name: "new-trigger",
  enabled: true,
  event: "manual.run",
  connection: "",
  allowedUsers: "*",
  qualifiers: {},
  daemon: "laptop",
  cwd: "/workspace/project",
  runMaxRuntime: "",
  steps: [newStepFormValue({ agent: "codex", mode: "full-access", prompt: "Do it." })],
};

function templateNamed(id: string) {
  const template = TRIGGER_TEMPLATES.find((candidate) => candidate.id === id);
  assert.ok(template !== undefined);
  return template;
}

describe("trigger templates", () => {
  it.each(TRIGGER_TEMPLATES)("$id saves once its audience is named", (template) => {
    const form = applyTriggerTemplate(BLANK, template, CONTEXT);
    const named =
      template.event === "schedule.tick"
        ? form
        : {
            ...form,
            allowedUsers: "octocat",
            qualifiers: { ...form.qualifiers, repo: "acme/app" },
          };

    assert.deepEqual(triggerFormErrors(named), {});
    const result = mergeTriggerForm("", named);
    assert.equal(result.status, "ok", result.status === "ok" ? "" : result.reason);
    assert.equal(named.name, template.id);
  });

  it("leaves who may start a GitHub template for the reader to decide", () => {
    for (const template of TRIGGER_TEMPLATES.filter(({ event }) => event !== "schedule.tick")) {
      const form = applyTriggerTemplate(BLANK, template, CONTEXT);
      assert.equal(form.allowedUsers, "");
      assert.ok(triggerFormErrors(form).allowedUsers);
      assert.equal(form.connection, "acme-github");
    }
  });

  it("keeps where it runs, the agent, and a name the reader typed", () => {
    const review = templateNamed("review-pull-request");
    const digest = templateNamed("daily-digest");
    const form = applyTriggerTemplate({ ...BLANK, name: "mine" }, review, CONTEXT);

    assert.equal(form.name, "mine");
    assert.equal(form.daemon, "laptop");
    assert.equal(form.cwd, "/workspace/project");
    assert.equal(form.steps[0]?.agent, "codex");
    assert.equal(form.steps[0]?.mode, "full-access");
    assert.equal(form.steps[0]?.githubConnection, "");

    const scheduled = applyTriggerTemplate(form, digest, CONTEXT);
    assert.equal(scheduled.connection, "");
    assert.equal(scheduled.recurrence?.timezone, "America/Chicago");
  });

  it("leaves the connection to the reader when there is more than one", () => {
    const connections = [...CONTEXT.connections, { provider: "github", slug: "other-github" }];
    const form = applyTriggerTemplate(BLANK, templateNamed("fix-failing-ci"), {
      ...CONTEXT,
      connections,
    });

    assert.equal(form.connection, "");
    assert.ok(triggerFormErrors(form).connection);
  });

  it("will not save the CI fixer without a repository, until the event changes", () => {
    const form = applyTriggerTemplate(BLANK, templateNamed("fix-failing-ci"), CONTEXT);
    assert.ok(triggerFormErrors(form)["qualifiers.repo"]);

    const other = changeTriggerEvent(form, "github.issue_created");
    assert.equal(triggerFormErrors(other)["qualifiers.repo"], undefined);
  });

  it("says which connection a template still needs", () => {
    const review = templateNamed("review-pull-request");
    const digest = templateNamed("daily-digest");
    assert.equal(missingTemplateProvider(review, []), "github");
    assert.equal(missingTemplateProvider(review, CONTEXT.connections), undefined);
    assert.equal(missingTemplateProvider(digest, []), undefined);
  });
});

describe("the push, wait, fix template", () => {
  const [template] = WORKFLOW_TEMPLATES;
  assert.ok(template !== undefined);
  const form = applyWorkflowTemplate(BLANK, template, CONTEXT);

  it("saves once the reader names the repository and who may run it", () => {
    assert.deepEqual(
      form.steps.map(({ id }) => id),
      ["run", "ci", "fix"],
    );
    assert.equal(form.steps[1]?.waitConnection, "acme-github");
    assert.equal(form.steps[2]?.agent, "codex");
    assert.equal(form.steps[2]?.mode, "full-access");
    assert.ok(Object.keys(triggerFormErrors(form)).length > 0);

    const [run, ci, fix] = form.steps;
    assert.ok(run !== undefined && ci !== undefined && fix !== undefined);
    const named = {
      ...form,
      allowedUsers: "octocat",
      steps: [run, { ...ci, waitRepo: "acme/app" }, fix],
    };
    assert.deepEqual(triggerFormErrors(named), {});
    const result = mergeTriggerForm("", named);
    assert.equal(result.status, "ok", result.status === "ok" ? "" : result.reason);
  });
});
