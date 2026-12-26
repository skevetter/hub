import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { validateHttpRequest, HttpRequestSchema } from "../config/request-step.js";
import { validateMcpServers } from "../config/mcp-servers.js";
import {
  newStepFormValue,
  mergeTriggerForm,
  projectTriggerForm,
  type TriggerFormValue,
} from "../triggers/configuration/editor.js";
import { TriggerDocumentSchema } from "../triggers/configuration/schema.js";
import {
  SERVICE_TEMPLATES,
  serviceTemplateReady,
  serviceTemplateYaml,
  type TemplateContext,
} from "../triggers/configuration/templates.js";
import { actionRequest, authHeaders, serviceForKey, SERVICES } from "./catalog.js";
import { agentPlaces, insertServiceAction, insertServiceServer } from "./insert.js";
import { leftoverPlaceholder, SERVICE_PLACEHOLDERS } from "./placeholders.js";

/** Every placeholder filled in, as an author would before saving. */
function filled(text: string): string {
  return SERVICE_PLACEHOLDERS.reduce(
    (result, placeholder) =>
      result.replaceAll(
        placeholder,
        placeholder === "JIRA_HOST" ? "acme.atlassian.net" : "value-1",
      ),
    text,
  );
}

const documentShape = z.object({
  target: z.unknown().optional(),
  steps: z.array(z.object({ id: z.string(), continuation: z.unknown().optional() })),
});

const AGENT_RUN = `name: example
on:
  manual.run:
    filters:
      from_users: [someone]
run:
  target: { daemon: box, cwd: /work }
  agent: { provider: codex, mode: full-access }
  prompt: Do the work.
`;

describe("service catalog", () => {
  it("has unique ids and describes every entry safely", () => {
    assert.equal(new Set(SERVICES.map(({ id }) => id)).size, SERVICES.length);
    for (const service of SERVICES) {
      assert.match(service.id, /^[a-z][a-z0-9-]*$/u);
      assert.equal(service.authHeader.format.split("{key}").length, 2, service.id);
      assert.match(service.keyHelpUrl, /^https:\/\//u);
      const ids = service.actions.map(({ id }) => id);
      assert.equal(new Set(ids).size, ids.length, service.id);
    }
  });

  it("sends each key only to the entry's hosts, or the customer's own", () => {
    for (const service of SERVICES) {
      const urls = [
        ...service.actions.map(({ request }) => request.url),
        ...(service.check === undefined ? [] : [service.check.url]),
        ...(service.mcp === undefined ? [] : [service.mcp.url]),
      ];
      for (const url of urls) {
        const parsed = new URL(filled(url));
        assert.equal(parsed.protocol, "https:");
        const own = service.ownHost !== undefined && parsed.host.endsWith(service.ownHost.suffix);
        assert.ok(own || service.hosts.includes(parsed.host), `${service.id} ${parsed.host}`);
      }
    }
  });

  it("writes every action as a valid request step once filled in", () => {
    for (const service of SERVICES) {
      for (const action of service.actions) {
        const request = actionRequest(service, action.id);
        assert.notEqual(request.headers["authorization"], undefined);
        validateHttpRequest(HttpRequestSchema.parse(JSON.parse(filled(JSON.stringify(request)))));
      }
      if (service.mcp !== undefined) {
        validateMcpServers(
          { [service.id]: { ...service.mcp, headers: authHeaders(service, service.keyName) } },
          "mcp_servers",
        );
      }
    }
  });

  it("lists every placeholder an action or template uses", () => {
    const bare = JSON.stringify([
      SERVICES.map((service) => service.actions),
      SERVICE_TEMPLATES.map((template) => template.body),
    ]).replaceAll(new RegExp(SERVICE_PLACEHOLDERS.join("|"), "gu"), "");
    assert.doesNotMatch(bare, /[A-Z]{3,}_[A-Z]+/u);
  });

  it("builds Jira and Trello credentials from their fields", () => {
    const jira = SERVICES.find(({ id }) => id === "jira");
    const trello = SERVICES.find(({ id }) => id === "trello");
    assert.equal(
      jira?.credential?.compose({ email: "a@b.co", token: "t" }),
      Buffer.from("a@b.co:t").toString("base64"),
    );
    assert.equal(
      trello?.credential?.compose({ key: "k", token: "t" }),
      'oauth_consumer_key="k", oauth_token="t"',
    );
  });

  it("recognizes a stored key by its name and hosts", () => {
    assert.equal(serviceForKey({ name: "sentry", hosts: ["sentry.io"] })?.id, "sentry");
    assert.equal(serviceForKey({ name: "sentry", hosts: ["example.com"] }), undefined);
    assert.equal(serviceForKey({ name: "jira", hosts: ["acme.atlassian.net"] })?.id, "jira");
    assert.equal(serviceForKey({ name: "jira", hosts: ["mcp.atlassian.com"] }), undefined);
  });
});

describe("adding a service to a trigger", () => {
  const sentry = SERVICES.find(({ id }) => id === "sentry");
  const jira = SERVICES.find(({ id }) => id === "jira");
  assert.ok(sentry !== undefined && jira !== undefined);

  it("turns a run into steps and appends the request", () => {
    const once = insertServiceAction(AGENT_RUN, sentry, "resolve-issue");
    const twice = insertServiceAction(once, sentry, "resolve-issue");
    const document = documentShape.parse(parse(twice));
    assert.deepEqual(document.target, { daemon: "box", cwd: "/work" });
    assert.deepEqual(
      document.steps.map(({ id }) => id),
      ["run", "sentry-resolve-issue", "sentry-resolve-issue-2"],
    );
    assert.deepEqual(document.steps[0]?.continuation, { mode: "conversation" });
  });

  it("refuses to save until every placeholder is replaced", () => {
    const yaml = insertServiceAction(AGENT_RUN, sentry, "resolve-issue");
    const refused = TriggerDocumentSchema.safeParse(parse(yaml));
    assert.deepEqual(
      refused.error?.issues.map(({ path, message }) => [path.join("."), message]),
      [["steps.1.request.url", "Replace SENTRY_ORG"]],
    );
    assert.ok(TriggerDocumentSchema.safeParse(parse(filled(yaml))).success);
    assert.equal(leftoverPlaceholder("SENTRY_ORGANIZATION"), undefined);
  });

  it("keeps an inserted step as written when the editor reads it", () => {
    const yaml = filled(insertServiceAction(AGENT_RUN, sentry, "create-release"));
    const projected = projectTriggerForm(yaml);
    assert.equal(projected.status, "editable");
    if (projected.status !== "editable") return;
    assert.deepEqual(mergeTriggerForm(yaml, projected.value), { status: "ok", yaml });
  });

  it("fills the customer's host from the saved key", () => {
    const yaml = insertServiceAction(AGENT_RUN, jira, "create-issue", {
      hosts: ["mcp.atlassian.com", "acme.atlassian.net"],
    });
    assert.match(yaml, /https:\/\/acme\.atlassian\.net\/rest\/api\/3\/issue/u);
  });

  it("adds an MCP server to the agent", () => {
    const [place] = agentPlaces(AGENT_RUN);
    assert.ok(place !== undefined);
    const yaml = insertServiceServer(AGENT_RUN, jira, place);
    assert.ok(TriggerDocumentSchema.safeParse(parse(yaml)).success);
    assert.match(yaml, /Basic \$\{\{ paseo\.keys\.jira \}\}/u);
    assert.throws(() => insertServiceServer(yaml, jira, place), /already has Jira/u);
  });
});

const BLANK: TriggerFormValue = {
  name: "new-trigger",
  enabled: true,
  event: "manual.run",
  connection: "",
  allowedUsers: "*",
  qualifiers: {},
  daemon: "box",
  cwd: "/work",
  runMaxRuntime: "",
  steps: [newStepFormValue({ agent: "codex", mode: "full-access" })],
};

describe("service templates", () => {
  const context: TemplateContext = { connections: [], storedKeys: [], timezone: "UTC" };

  it("waits until the form says where it runs and which agent runs", () => {
    assert.ok(serviceTemplateReady(BLANK));
    assert.ok(!serviceTemplateReady({ ...BLANK, cwd: "" }));
  });

  it.each(SERVICE_TEMPLATES)("$id writes an agent step and then the request", (template) => {
    const yaml = serviceTemplateYaml(BLANK, template, context);
    const document = documentShape.parse(parse(yaml));
    assert.deepEqual(
      document.steps.map(({ id }) => id),
      ["run", `${template.service}-${template.action}`],
    );
    assert.match(yaml, /steps\.run\.outputs\.summary/u);
    // Once the capitals are replaced, what the template wrote can be saved.
    const saved = TriggerDocumentSchema.safeParse(parse(filled(yaml)));
    assert.ok(saved.success, saved.error?.message);
  });
});
