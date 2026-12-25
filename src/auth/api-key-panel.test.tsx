import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import {
  ApiKeyFormFields,
  ApiKeySecretContent,
  ApiKeyTable,
  ApiKeyTriggerField,
  SignerRevealContent,
  apiKeyDetailRows,
  apiKeyFormPayload,
  type ApiKeyAuthentication,
  type ApiKeyRecord,
  type ApiKeySigningAvailability,
  type ApiKeyTriggerChoices,
  type ApiKeyWebhookSettings,
} from "./api-key-presentation.js";
import { SummaryPanel } from "../components/app/summary-panel.js";
import type { ApiKeyScope } from "./api-key-contract.js";

const triggers: ApiKeyTriggerChoices = {
  status: "success",
  data: { names: ["build-finished", "deploy-ready"] },
  error: null,
};

const noop = () => {};
const loading = { status: "pending", data: undefined, error: null } as const;
const unavailable = { status: "error", data: undefined, error: null } as const;
const emptyTriggers: ApiKeyTriggerChoices = {
  status: "success",
  data: { names: [] },
  error: null,
};
const webhookSettings: ApiKeyWebhookSettings = {
  status: "success",
  data: { baseUrl: "https://hub.example.test" },
  error: null,
};

const renderFields = (
  name: string,
  scopes: ApiKeyScope[] = ["events:send"],
  actorOverride?: string,
) =>
  renderToStaticMarkup(
    <ApiKeyFormFields
      name={name}
      actorOverride={actorOverride}
      scopes={scopes}
      triggers={triggers}
      scopeError={undefined}
      onNameChange={noop}
      onActorChange={noop}
      onScopeChange={noop}
    />,
  );

function form(scopes = ["events:send"], actor = "ci-partner") {
  const data = new FormData();
  data.set("name", "CI Partner");
  data.set("actor", actor);
  for (const scope of scopes) data.append("scopes", scope);
  return data;
}

const record: ApiKeyRecord = {
  id: "legacy-key",
  name: "Legacy key",
  prefix: "paseo_pk_example",
  scopes: ["runs:dispatch"],
  actor: null,
  allowedTriggers: null,
  createdAt: "2026-11-14T12:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  revokedReason: null,
  expiresAt: null,
};

const NOW = Date.parse("2026-11-26T12:00:00.000Z");

const renderTable = (records: ApiKeyRecord[]) =>
  renderToStaticMarkup(
    <ApiKeyTable records={records} canManage={false} busy={false} onRevoke={noop} now={NOW} />,
  );

function input(markup: string, name: string): string {
  return (
    [...markup.matchAll(/<input\b[^>]*>/gu)]
      .map(([element]) => element)
      .find((element) => element.includes(`name="${name}"`)) ?? ""
  );
}

describe("API key form", () => {
  it("reactively derives the actor from the name until the user overrides it", () => {
    assert.match(input(renderFields("CI Partner"), "actor"), /value="ci-partner"/u);
    assert.match(input(renderFields("Deploy Worker"), "actor"), /value="deploy-worker"/u);
    assert.match(
      input(renderFields("Deploy Worker", ["events:send"], "custom.actor"), "actor"),
      /value="custom.actor"/u,
    );
    assert.match(
      input(renderFields("Different name", ["events:send"], "custom.actor"), "actor"),
      /value="custom.actor"/u,
    );
    assert.match(input(renderFields("CI Partner", ["events:send"], ""), "actor"), /value=""/u);
  });

  it("offers Send events and requires an actor only for that scope", () => {
    const markup = renderFields("CI Partner");
    assert.match(markup, /Send events/u);
    assert.match(markup, /name="scopes"[^>]*value="events:send"/u);
    assert.match(input(markup, "actor"), /required=""/u);
    assert.match(input(markup, "actor"), /maxLength="63"/u);
    assert.doesNotMatch(
      input(renderFields("CI Partner", ["projects:read"]), "actor"),
      /required=/u,
    );
  });

  it("submits the read-only timeline scope without granting dispatch", () => {
    const markup = renderFields("Timeline reader", ["runs:read"]);
    assert.match(markup, /Read runs/u);
    const checkbox = [...markup.matchAll(/<input\b[^>]*>/gu)].find(([element]) =>
      element.includes('value="runs:read"'),
    )?.[0];
    assert.ok(checkbox);
    assert.match(checkbox, /checked=""/u);
    const result = apiKeyFormPayload(form(["runs:read"]));
    assert.equal(result.success, true);
    if (result.success) assert.deepEqual(result.data.scopes, ["runs:read"]);
  });

  it("renders the reusable checkbox list with empty selection meaning any allowed actor trigger", () => {
    const markup = renderToStaticMarkup(<ApiKeyTriggerField triggers={triggers} />);
    assert.match(markup, /Allowed triggers/u);
    assert.match(markup, /Leave the selection empty to allow any trigger this actor may reach/u);
    assert.match(markup, /type="checkbox"/u);
    assert.match(markup, /name="allowedTriggers"[^>]*value="build-finished"/u);
    assert.match(markup, /name="allowedTriggers"[^>]*value="deploy-ready"/u);
  });

  it("disables the trigger field while loading", () => {
    const markup = renderToStaticMarkup(<ApiKeyTriggerField triggers={loading} />);
    assert.match(input(markup, "allowedTriggers"), /disabled=""/u);
    assert.match(markup, /Loading triggers\.\.\./u);
  });

  it("offers an editable names fallback and a meaningful list failure", () => {
    const markup = renderToStaticMarkup(<ApiKeyTriggerField triggers={unavailable} />);
    assert.match(markup, /Triggers unavailable/u);
    assert.match(markup, /Hub did not receive the trigger list/u);
    assert.match(markup, /enter trigger names below/u);
    assert.match(markup, /separated by commas or spaces/u);
    assert.match(input(markup, "allowedTriggers"), /type="text"/u);
    assert.doesNotMatch(input(markup, "allowedTriggers"), /disabled=/u);
  });

  it("shows trigger creation guidance without blocking key creation", () => {
    const markup = renderToStaticMarkup(<ApiKeyTriggerField triggers={emptyTriggers} />);
    assert.match(markup, /No webhook triggers/u);
    assert.match(markup, /Create a manual\.run trigger first/u);
    assert.match(markup, /You can still create this key now/u);
    assert.doesNotMatch(markup, /required=|disabled=/u);
  });

  it("creates an explicit identity and converts empty selection to null, never deny-all", () => {
    const result = apiKeyFormPayload(form());
    assert.equal(result.success, true);
    if (!result.success) return;
    assert.equal(result.data.actor, "ci-partner");
    assert.deepEqual(result.data.scopes, ["events:send"]);
    assert.equal(result.data.allowedTriggers, null);
  });

  it("submits selected names and accepts future trigger names from the fallback", () => {
    const selected = form();
    selected.append("allowedTriggers", "build-finished");
    selected.append("allowedTriggers", "deploy-ready");
    const fallback = form();
    fallback.set("allowedTriggers", "build-finished, deploy-ready\nfuture-trigger");
    const selectedResult = apiKeyFormPayload(selected);
    const fallbackResult = apiKeyFormPayload(fallback);
    assert.equal(selectedResult.success, true);
    assert.equal(fallbackResult.success, true);
    if (selectedResult.success) {
      assert.deepEqual(selectedResult.data.allowedTriggers, ["build-finished", "deploy-ready"]);
    }
    if (fallbackResult.success) {
      assert.deepEqual(fallbackResult.data.allowedTriggers, [
        "build-finished",
        "deploy-ready",
        "future-trigger",
      ]);
    }
  });

  it("enforces the actor, scope and trigger constraints before submitting", () => {
    assert.equal(apiKeyFormPayload(form([], "ci-partner")).success, false);
    assert.equal(apiKeyFormPayload(form(["events:send"], "")).success, false);
    assert.equal(apiKeyFormPayload(form(["events:send"], "Bad Actor")).success, false);
    assert.equal(apiKeyFormPayload(form(["events:send"], ".invalid-start")).success, false);
    assert.equal(apiKeyFormPayload(form(["events:send"], "a".repeat(64))).success, false);
    const actorless = apiKeyFormPayload(form(["projects:read"], ""));
    assert.equal(actorless.success, true);
    if (actorless.success) assert.equal(actorless.data.actor, null);
    for (const names of [
      "Bad Trigger",
      "build-finished, build-finished",
      Array.from({ length: 51 }, (_, index) => `trigger-${index}`).join(","),
    ]) {
      const data = form();
      data.set("allowedTriggers", names);
      assert.equal(apiKeyFormPayload(data).success, false);
    }
  });
});

const bearer: ApiKeyAuthentication = {
  auth: undefined,
  signingAvailability: "disabled",
  previousDeadline: undefined,
  overlapActive: false,
};
const renderDetails = (key: ApiKeyRecord) =>
  renderToStaticMarkup(<SummaryPanel label="API key" rows={apiKeyDetailRows(key, bearer)} />);

describe("API key table", () => {
  it("fits with four columns and keeps the rest in the details", () => {
    const markup = renderTable([{ ...record, lastUsedAt: null }]);
    for (const header of ["Status", "Name", "Last used"]) {
      assert.match(markup, new RegExp(`>${header}<`, "u"));
    }
    for (const header of ["Authentication", "Scopes", "Actor", "Triggers", "Created"]) {
      assert.doesNotMatch(markup, new RegExp(`<th[^>]*>${header}<`, "u"));
    }
    assert.match(markup, /Legacy key/u);
    assert.match(markup, /paseo_pk_example/u);
    assert.match(markup, /Never/u);
    assert.match(markup, /Actions for Legacy key/u);
  });

  it("reads a key past its expiry as Expired, not Active", () => {
    const markup = renderTable([{ ...record, expiresAt: "2026-11-26T11:00:00.000Z" }]);
    assert.match(markup, />Expired</u);
    assert.doesNotMatch(markup, />Active</u);
  });

  it("keeps a key with a future or no expiry live", () => {
    assert.match(renderTable([{ ...record }]), />Active</u);
    const expiring = renderTable([{ ...record, expiresAt: "2026-11-26T13:00:00.000Z" }]);
    assert.match(expiring, />Expiring</u);
    assert.doesNotMatch(expiring, />Expired</u);
  });

  it("reads a revoked key as Revoked even when its expiry has passed", () => {
    const markup = renderTable([
      { ...record, revokedAt: "2026-11-15T12:00:00.000Z", expiresAt: "2026-11-26T11:00:00.000Z" },
    ]);
    assert.match(markup, />Revoked</u);
  });

  it("says why Hub revoked a key, and shows the prefix for any other key", () => {
    const revoked = renderTable([
      {
        ...record,
        revokedAt: "2026-11-15T12:00:00.000Z",
        revokedReason: "creator_lost_manager_access",
      },
    ]);
    assert.match(revoked, /Revoked: its creator lost manager access/u);
    assert.doesNotMatch(revoked, /paseo_pk_example/u);
    const byHand = renderTable([{ ...record, revokedAt: "2026-11-15T12:00:00.000Z" }]);
    assert.doesNotMatch(byHand, /creator lost manager access/u);
    assert.match(byHand, /paseo_pk_example/u);
  });

  it("offers details to read-only members and for revoked keys", () => {
    const markup = renderTable([{ ...record, revokedAt: "2026-11-15T12:00:00.000Z" }]);
    assert.match(markup, /Actions for Legacy key/u);
  });

  it("identifies legacy actorless keys in the details", () => {
    const markup = renderDetails(record);
    assert.match(markup, />Actor</u);
    assert.match(markup, />Allowed triggers</u);
    assert.match(markup, />none</u);
    assert.match(markup, />All</u);
    assert.match(markup, /Bearer token/u);
  });

  it("distinguishes unrestricted keys, deny-all keys and named restrictions", () => {
    const denyAll = renderDetails({ ...record, actor: "ci-partner", allowedTriggers: [] });
    assert.match(denyAll, />None</u);
    assert.match(denyAll, />ci-partner</u);
    const named = renderDetails({
      ...record,
      scopes: ["events:send"],
      actor: "build-worker",
      allowedTriggers: ["build-finished", "deploy-ready"],
    });
    assert.match(named, />build-worker</u);
    assert.match(named, /build-finished, deploy-ready/u);
    assert.match(named, /Send events/u);
  });
});

describe("one-time API key presentation", () => {
  it("keeps the one-time secret separate from the placeholder curl using the configured origin", () => {
    const secret = "paseo_pk_fake_only_once";
    const markup = renderToStaticMarkup(
      <ApiKeySecretContent secret={secret} settings={webhookSettings} />,
    );
    assert.match(markup, /This secret cannot be recovered/u);
    assert.equal(markup.split(secret).length - 1, 1);
    assert.match(markup, /Generated API key/u);
    const sample = markup.match(/<pre\b[^>]*>[\s\S]*?<\/pre>/u)?.[0];
    assert.ok(sample);
    assert.match(sample, /https:\/\/hub\.example\.test\/api\/v1\/hooks\/your-trigger-name/u);
    assert.match(sample, /Authorization: Bearer \$HUB_KEY/u);
    assert.doesNotMatch(sample, /paseo_pk_/u);
    assert.match(markup, /Copy curl/u);
  });

  it("keeps the secret available while the webhook address is loading", () => {
    const markup = renderToStaticMarkup(
      <ApiKeySecretContent secret="fake-secret" settings={loading} />,
    );
    assert.match(markup, /fake-secret/u);
    assert.match(markup, /Loading webhook address/u);
    assert.doesNotMatch(markup, /curl -sS|\/api\/v1\/hooks\//u);
  });

  it("shows an address failure without fabricating a URL or losing the secret", () => {
    const markup = renderToStaticMarkup(
      <ApiKeySecretContent secret="fake-secret" settings={unavailable} />,
    );
    assert.match(markup, /fake-secret/u);
    assert.match(markup, /Webhook example unavailable/u);
    assert.match(markup, /Hub did not receive the webhook address/u);
    assert.doesNotMatch(markup, /curl -sS|\/api\/v1\/hooks\//u);
  });
});

const keyId = "5bc27548-a159-4d3b-a85a-ff5713fde2cc";
const targetTriggerId = "d79c7455-a094-481e-aad2-ecfd6178ecf1";
const signingSecret = "paseo_whsec_fake-browser-test-secret";

const issued = {
  signingSecret,
  trigger: "build-finished",
  keyId,
  profile: "github_sha256",
} as const;
const providedReveal = { trigger: "build-finished", keyId, profile: "stripe" } as const;
const signedRecord: ApiKeyRecord = {
  ...record,
  id: keyId,
  actor: "sender",
  scopes: ["events:send"],
  allowedTriggers: ["build-finished"],
  authentication: {
    mode: "hmac",
    profile: "github_sha256",
    targetTriggerId,
    header: null,
    prefix: null,
    secretSource: "generated",
    currentVersionId: keyId,
    previousVersionId: targetTriggerId,
    previousAcceptUntil: "2000-01-01T00:00:00.000Z",
  },
};
const records = [signedRecord];

describe("signed webhook keys", () => {
  it("requires a selected trigger id and submits only the fixed scope", () => {
    const fields = form(["runs:read"]);
    assert.equal(apiKeyFormPayload(fields, true).success, false);
    fields.set("targetTriggerId", targetTriggerId);
    fields.set("profile", "github_sha256");
    fields.set("secretSource", "generated");
    const payload = apiKeyFormPayload(fields, true);
    assert.equal(payload.success, true);
    assert.deepEqual(payload.data.authentication, {
      mode: "hmac",
      profile: "github_sha256",
      targetTriggerId,
      secretSource: "generated",
    });
    assert.deepEqual(payload.data.scopes, ["events:send"]);
    assert.equal(payload.data.allowedTriggers, null);
  });

  it("renders copy controls only in the reveal and expiry metadata in the table", () => {
    const reveal = renderToStaticMarkup(
      <SignerRevealContent settings={webhookSettings} reveal={issued} />,
    );

    assert.match(reveal, /Copy signing secret/u);
    assert.match(reveal, /hub.example.test\/api\/v1\/hooks\/build-finished\/signers\//u);
    assert.ok(reveal.includes(signingSecret));
    const table = renderTable(records);
    assert.match(table, /GitHub SHA-256/u);
    assert.ok(!table.includes(signingSecret));
    assert.ok(!table.includes(signedRecord.prefix));
    const provided = renderToStaticMarkup(
      <SignerRevealContent settings={webhookSettings} reveal={providedReveal} />,
    );
    assert.doesNotMatch(provided, /Copy signing secret/u);
    assert.match(provided, /Copy webhook URL/u);
    const details = (signingAvailability: ApiKeySigningAvailability, overlapActive: boolean) =>
      renderToStaticMarkup(
        <SummaryPanel
          label="API key"
          rows={apiKeyDetailRows(signedRecord, {
            auth: signedRecord.authentication,
            signingAvailability,
            previousDeadline: signedRecord.authentication?.previousAcceptUntil,
            overlapActive,
          })}
        />,
      );
    assert.match(details("disabled", false), /Signature authentication disabled/u);
    assert.match(details("enabled", false), /Previous version expired/u);
  });
});
