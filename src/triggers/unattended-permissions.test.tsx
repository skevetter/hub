import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import {
  checkoutLimit,
  hasCheckoutOptions,
  replacedOptions,
  withCheckoutLimit,
} from "./configuration/checkout-limit.js";
import { newStepFormValue, type TriggerFormValue } from "./configuration/editor.js";
import { UnattendedPermissions } from "./unattended-permissions.js";

const form: TriggerFormValue = {
  name: "fix-ci",
  enabled: true,
  event: "github.workflow_run_completed",
  connection: "",
  allowedUsers: "",
  qualifiers: {},
  daemon: "devbox",
  cwd: "/workspace/webapp",
  runMaxRuntime: "",
  steps: [newStepFormValue()],
};

const noop = () => undefined;
const render = (provider: string | undefined) =>
  renderToStaticMarkup(
    <UnattendedPermissions form={form} onChange={noop} index={0} provider={provider} />,
  );

describe("limiting an unattended agent to its checkout", () => {
  it("says what happens to a prompt and offers the limit where Hub has one", () => {
    assert.match(render("claude"), /fails the run/u);
    assert.match(render("claude"), /Limit to the checkout/u);
    assert.doesNotMatch(render("opencode"), /Limit to the checkout/u);
  });

  it("keeps the author's other options", () => {
    const limit = checkoutLimit("codex");
    assert(limit !== undefined);
    assert.deepEqual(JSON.parse(withCheckoutLimit(limit, '{"web_search":"disabled"}') ?? ""), {
      web_search: "disabled",
      approval_policy: "never",
    });
  });

  it("leaves options it cannot read alone", () => {
    const limit = checkoutLimit("claude");
    assert(limit !== undefined);
    assert.equal(withCheckoutLimit(limit, "{nope"), undefined);
  });
});

describe("what the limit would replace", () => {
  const claude = checkoutLimit("claude");
  assert(claude !== undefined);

  it("names only the options the author wrote differently", () => {
    assert.deepEqual(replacedOptions(claude, '{"sandbox":{"enabled":false},"other":1}'), [
      "sandbox",
    ]);
    assert.deepEqual(replacedOptions(claude, ""), []);
    assert.deepEqual(replacedOptions(claude, "{nope"), []);
  });

  it("knows when the limit is already in place", () => {
    assert.equal(hasCheckoutOptions(claude, withCheckoutLimit(claude, "") ?? ""), true);
    assert.equal(hasCheckoutOptions(claude, ""), false);
  });
});
