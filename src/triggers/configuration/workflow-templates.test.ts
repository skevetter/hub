import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { isRequestStep } from "../../config/compiler.js";
import { mergeTriggerForm, projectTriggerForm } from "./editor.js";
import { compileTriggerDocument } from "./index.js";
import { TEMPLATE_GALLERY } from "./templates.js";
import { WORKFLOW_TEMPLATES } from "./workflow-template-list.js";
import {
  fillWorkflowTemplate,
  templateAgents,
  templateFields,
  type TemplateCheckout,
  type TemplateValues,
  type WorkflowTemplate,
} from "./workflow-templates.js";

const VALUES: TemplateValues = {
  UPDATE_BOT: "renovate[bot]",
  DAEMON: "devbox",
  CWD: "/srv/checkouts/webapp",
  REPOSITORY: "acme/webapp",
  BASE_BRANCH: "main",
  CONNECTION: "acme-github",
  INSTALL_COMMAND: "npm ci",
  SLACK_CONNECTION: "acme-slack",
  CHANNEL: "C0123456789",
  FROM_USERS: "alice, bob",
  ACTORS: "alice@example.com",
  SENTRY_ORG: "acme",
  SERVICE_HOST: "status.example.com",
  TIMEZONE: "America/Chicago",
};

function filled(
  template: WorkflowTemplate,
  values: TemplateValues = VALUES,
  checkout: TemplateCheckout = "dedicated",
): string {
  const result = fillWorkflowTemplate(template, values, { checkout });
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result.yaml;
}

describe("workflow templates", () => {
  it.each(WORKFLOW_TEMPLATES)("$id compiles once filled, and not before", (template) => {
    const yaml = filled(template);

    assert.doesNotMatch(yaml, /\{\{[A-Z_]+\}\}/u);
    compileTriggerDocument(yaml);
    assert.throws(() => compileTriggerDocument(template.yaml));
    const leftover = yaml.replace("/srv/checkouts/webapp", "{{CWD}}");
    assert.throws(() => compileTriggerDocument(leftover), /Replace \{\{CWD\}\}/u);
    assert.ok(template.needs.length > 0);
  });

  it.each(WORKFLOW_TEMPLATES)("$id opens in the form and saves unchanged", (template) => {
    const yaml = filled(template);
    const projected = projectTriggerForm(yaml);
    assert.equal(projected.status, "editable", JSON.stringify(projected));
    if (projected.status !== "editable") return;
    assert.deepEqual(mergeTriggerForm(yaml, projected.value), { status: "ok", yaml });
  });

  it.each(WORKFLOW_TEMPLATES)("$id changes only the line of an edited request URL", (template) => {
    const yaml = filled(template);
    const projected = projectTriggerForm(yaml);
    assert.equal(projected.status, "editable");
    if (projected.status !== "editable") return;
    for (const [index, step] of projected.value.steps.entries()) {
      if (step.action !== "request") continue;
      const steps = projected.value.steps.with(index, {
        ...step,
        requestUrl: `${step.requestUrl}x`,
      });
      const merged = mergeTriggerForm(yaml, { ...projected.value, steps });
      assert.equal(merged.status, "ok", JSON.stringify(merged));
      if (merged.status !== "ok") return;
      const after = merged.yaml.split("\n");
      assert.equal(after.length, yaml.split("\n").length, merged.yaml);
      assert.equal(yaml.split("\n").filter((line, at) => line !== after[at]).length, 1);
    }
  });

  it.each(["dedicated", "worktree"] as const)(
    "grants only what opening a pull request needs in %s templates",
    (checkout) => {
      const templates = new Set<string>();
      for (const template of WORKFLOW_TEMPLATES) {
        const { events } = compileTriggerDocument(filled(template, VALUES, checkout));
        const requests = events
          .flatMap(({ steps }) => steps.filter(isRequestStep))
          .filter(({ request }) => new URL(request.url).host === "api.github.com");
        for (const step of requests) {
          templates.add(template.id);
          assert.equal(step.request.method, "POST");
          assert.equal(step.request.url, "https://api.github.com/repos/acme/webapp/pulls");
          assert.deepEqual(step.github?.repositories, ["acme/webapp"]);
          assert.deepEqual(step.github?.permissions, { contents: "read", pull_requests: "write" });
          assert.equal(step.github?.connection, "acme-github");
        }
      }
      assert.deepEqual(
        templates,
        new Set(["implement-issue", "plan-approve-apply", "weekly-dependency-update"]),
      );
    },
  );

  it.each(WORKFLOW_TEMPLATES)("$id refuses every blank field", (template) => {
    const result = fillWorkflowTemplate(template, {});

    assert.equal(result.status, "invalid");
    assert.deepEqual(
      result.status === "invalid" ? Object.keys(result.errors) : [],
      templateFields(template),
    );
  });

  it("keeps a read-only agent from writing, inside the sandbox's filesystem rules", () => {
    const plan = WORKFLOW_TEMPLATES.find(({ id }) => id === "plan-approve-apply");
    assert.ok(plan !== undefined);

    assert.match(filled(plan), /filesystem:\n(?: {12}.*\n)*? {12}denyWrite:/u);
    const worktree = filled(plan, VALUES, "worktree");
    assert.match(
      worktree,
      /allowRead: \[ "\/srv\/checkouts\/webapp\/\.git" \]\n\s+denyWrite: \[ "~\/", "\/srv\/checkouts\/webapp\/\.git" \]/u,
    );
    assert.match(
      worktree,
      /allowRead: \[ "\/srv\/checkouts\/webapp\/\.git" \]\n\s+allowWrite: \[ "\/srv\/checkouts\/webapp\/\.git\/objects", "\/srv\/checkouts\/webapp\/\.git\/worktrees" \]/u,
    );
    for (const name of ["HEAD", "index", "info", "logs", "packed-refs", "refs"])
      assert.match(
        worktree,
        new RegExp(`denyWrite: \\[[^\\]]*"/srv/checkouts/webapp/\\.git/${name}"`, "u"),
      );
  });

  it.each(WORKFLOW_TEMPLATES.filter((template) => template.worktreeYaml !== undefined))(
    "$id uses only absolute sandbox paths in its worktree document",
    (template) => {
      const yaml = filled(template, VALUES, "worktree");
      const paths = [
        ...yaml.matchAll(/(?:denyRead|allowRead|denyWrite|allowWrite): \[([^\]]*)\]/gu),
      ];
      assert.ok(paths.length > 0);
      for (const [, list] of paths) {
        assert.ok(list !== undefined);
        for (const [, path] of list.matchAll(/"([^"]+)"/gu)) {
          assert.ok(path !== undefined);
          assert.match(path, /^(?:\/|~\/)/u);
        }
      }
    },
  );

  it("names every person who may start it, and keeps the comments", () => {
    const [fixer] = WORKFLOW_TEMPLATES;
    assert.ok(fixer !== undefined);
    const yaml = filled(fixer);

    assert.match(yaml, /from_users: \[ ?"?alice"?, "?bob"? ?\]/u);
    assert.match(yaml, /# Commands run in a sandbox/u);
  });

  it("will not let a typed value change the document", () => {
    const [fixer] = WORKFLOW_TEMPLATES;
    assert.ok(fixer !== undefined);
    for (const [field, value] of [
      ["REPOSITORY", "acme/webapp; rm -rf ~"],
      ["BASE_BRANCH", "--upload-pack=x"],
      ["FROM_USERS", "*"],
      ["CWD", "relative/path"],
    ] as const) {
      const result = fillWorkflowTemplate(
        { ...fixer, yaml: `${fixer.yaml}# {{BASE_BRANCH}}\n` },
        { ...VALUES, [field]: value },
      );
      assert.equal(result.status, "invalid", field);
    }
    const yaml = filled(fixer, { ...VALUES, DAEMON: "x\nenabled: false" });
    assert.doesNotMatch(yaml, /^enabled: false/mu);
  });

  it.each(WORKFLOW_TEMPLATES)(
    "$id offers a worktree only when it needs a marked checkout",
    (template) => {
      const yaml = filled(template);
      const marked = yaml.includes("paseo-hub-checkout");

      assert.equal(template.worktreeYaml !== undefined, marked);
      if (!marked) {
        assert.doesNotMatch(yaml, /`git (?:checkout [^`]*-f\b|clean\b|reset\b|stash\b|restore\b)/u);
      }
    },
  );

  it.each([
    "fix-failing-ci",
    "implement-issue",
    "plan-approve-apply",
    "push-wait-fix",
    "fix-until-green",
    "weekly-dependency-update",
  ])("%s can use a dedicated checkout or an authored worktree", (id) => {
    const template = WORKFLOW_TEMPLATES.find((candidate) => candidate.id === id);
    assert.ok(template !== undefined);
    const values = { ...VALUES, BASE_BRANCH: "release/stable" };
    const dedicated = filled(template, values);
    const { authored: original } = compileTriggerDocument(dedicated);
    assert.deepEqual(original.concurrency, { limit: 1, when_full: "queue" });
    assert.equal(original.target?.worktree, undefined);
    assert.match(dedicated, /paseo-hub-checkout/u);
    assert.match(dedicated, /g clean -qfdx/u);

    const fresh = filled(template, values, "worktree");
    assert.doesNotMatch(fresh, /paseo-hub-checkout|clean -[a-z]*x/u);
    const { authored, environment } = compileTriggerDocument(fresh);
    assert.equal(authored.concurrency, undefined);
    assert.equal(environment.kind, "daemon");
    assert.deepEqual(environment.worktree, {
      mode: "branch-off",
      newBranch: "hub/${{ paseo.execution.id }}",
      base: "release/stable",
    });
    assert.deepEqual(
      authored.steps?.map((step) => step.id),
      original.steps?.map((step) => step.id),
    );

    const projected = projectTriggerForm(fresh);
    assert.equal(projected.status, "editable", JSON.stringify(projected));
    assert.deepEqual(mergeTriggerForm(fresh, projected.value), { status: "ok", yaml: fresh });
  });

  it("asks for an authored base for a CI fix only when using a worktree", () => {
    const template = WORKFLOW_TEMPLATES.find(({ id }) => id === "fix-failing-ci");
    assert.ok(template !== undefined);
    const { BASE_BRANCH: _base, ...values } = VALUES;

    assert.match(filled(template, values), /remote_git fetch .*\.git HEAD/u);
    for (const base of ["", "${{ github.workflow_run.branch }}"]) {
      const result = fillWorkflowTemplate(
        template,
        { ...values, BASE_BRANCH: base },
        { checkout: "worktree" },
      );
      assert.equal(result.status, "invalid");
      assert.ok(result.errors.BASE_BRANCH);
    }
  });

  it.each(WORKFLOW_TEMPLATES)("$id starts every agent lean, under a cost cap", (template) => {
    const yaml = filled(template);

    const agents = yaml.match(/provider: claude/gu) ?? [];
    for (const option of [/mcp__paseo/gu, /strict-mcp-config: null/gu]) {
      assert.equal(yaml.match(option)?.length, agents.length);
    }
    assert.match(yaml, /^limits:\n(?: {2}.*\n)*? {2}(?:run|daily)_cost_usd: /mu);
  });

  it("reviews a person's draft when it opens and checks its own comments for the commit", () => {
    const review = WORKFLOW_TEMPLATES.find(({ id }) => id === "review-pull-request");
    assert.ok(review !== undefined);
    const yaml = filled(review);

    assert.match(yaml, /github\.pull_request_created:/u);
    assert.match(yaml, /github\.pull_request_ready_for_review:/u);
    assert.match(yaml, /--json headRefOid,comments/u);
    assert.match(yaml, /viewerDidAuthor/u);
    assert.match(yaml, /first line[\s\S]*Reviewed commit: <full SHA/u);
    assert.doesNotMatch(yaml, /author\.is_bot|isDraft/u);
  });

  it("sets the model picked for a step, and no other", () => {
    const plan = WORKFLOW_TEMPLATES.find(({ id }) => id === "plan-approve-apply");
    const review = WORKFLOW_TEMPLATES.find(({ id }) => id === "review-pull-request");
    assert.ok(plan !== undefined && review !== undefined);
    assert.deepEqual(
      templateAgents(plan).map(({ step }) => step),
      ["plan", "apply"],
    );

    const planned = fillWorkflowTemplate(plan, VALUES, {
      models: { plan: "claude-haiku-4-5" },
      checkout: "worktree",
    });
    assert.equal(planned.status, "ok");
    assert.equal(planned.status === "ok" && planned.yaml.match(/model: /gu)?.length, 1);
    compileTriggerDocument(planned.status === "ok" ? planned.yaml : "");

    const reviewed = fillWorkflowTemplate(review, VALUES, { models: { run: "claude-haiku-4-5" } });
    assert.match(reviewed.status === "ok" ? reviewed.yaml : "", /model: claude-haiku-4-5/u);
  });

  it("opens a draft pull request only for work committed after the approval", () => {
    const plan = WORKFLOW_TEMPLATES.find(({ id }) => id === "plan-approve-apply");
    assert.ok(plan !== undefined);
    const yaml = filled(plan);

    const steps = [...yaml.matchAll(/^ {2}- id: (\S+)/gmu)].map((match) => match[1]);
    assert.deepEqual(steps, [
      "install",
      "plan",
      "approve",
      "apply",
      "push",
      "title",
      "pull-request",
    ]);
    assert.match(yaml, /refuse "the apply step made no commit"/u);
    // No agent holds a GitHub token.
    assert.equal(yaml.match(/contents: write/gu)?.length, 1);
    compileTriggerDocument(yaml);
  });

  it.each(["implement-issue", "plan-approve-apply", "weekly-dependency-update"])(
    "%s uses the commit subject as its pull request title",
    (id) => {
      const template = WORKFLOW_TEMPLATES.find((candidate) => candidate.id === id);
      assert.ok(template !== undefined);
      for (const checkout of ["dedicated", "worktree"] as const) {
        const yaml = filled(template, VALUES, checkout);
        compileTriggerDocument(yaml);
        const { steps } = z
          .object({
            steps: z.array(
              z.looseObject({
                id: z.string(),
                if: z.string().optional(),
                github: z.unknown().optional(),
                request: z
                  .object({ body: z.object({ title: z.string(), body: z.string() }) })
                  .optional(),
              }),
            ),
          })
          .parse(parse(yaml));
        const title = steps.find((item) => item.id === "title");
        const pull = steps.find((item) => item.id === "pull-request");
        assert.ok(title && pull?.request);
        assert.equal(title.if, pull.if);
        assert.equal(title.github, undefined);
        assert.equal(pull.request.body.title, "${{ steps.title.outputs.output_tail }}");
        if (id === "implement-issue") {
          assert.match(
            pull.request.body.body,
            /Closes #\$\{\{ steps\.issue\.outputs\.output_tail \}\}/u,
          );
          assert.ok(steps.some((item) => item.id === "issue"));
        }
      }
    },
  );

  it("does not end a dependency update as succeeded when its checks failed", () => {
    const update = WORKFLOW_TEMPLATES.find(({ id }) => id === "weekly-dependency-update");
    assert.ok(update !== undefined);
    const yaml = filled(update);

    assert.match(yaml, /if: .*steps\.update\.outputs\.result == 'checks_failed'/u);
    assert.match(yaml, /tools: Bash$/mu);
    compileTriggerDocument(yaml);
  });

  it("lists the gallery by what a person does first", () => {
    assert.deepEqual(TEMPLATE_GALLERY.map(({ template }) => template.id).slice(0, 5), [
      "fix-failing-ci",
      "review-pull-request",
      "implement-issue",
      "comment-request",
      "plan-approve-apply",
    ]);
    assert.equal(TEMPLATE_GALLERY.length, 16);
  });
});
