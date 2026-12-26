import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { TEST_DAEMON_SLUG } from "../test-utils/project-configuration.js";
import { WORKFLOW_TEMPLATES } from "../triggers/configuration/workflow-template-list.js";
import { fillWorkflowTemplate } from "../triggers/configuration/workflow-templates.js";
import { OrganizationTriggerStore } from "../triggers/store.js";
import { webhookFixture } from "./test-utils/webhook-fixture.js";

// Bodies as sent by Uptime Kuma 2.5.13 and Beszel 0.21.2, set up as docs/monitoring-alerts.md says.
const KUMA_DOWN = {
  message: "[shop] [🔴 Down] connect ECONNREFUSED 127.0.0.1:9",
  monitor: "shop",
  status: "down",
};
const KUMA_UP = { message: "[shop] [✅ Up] 200 - OK", monitor: "shop", status: "up" };
const KUMA_TEST = {
  message: "Paseo Hub Testing",
  monitor: "Monitor Name not available",
  status: "down",
};
const BESZEL_DOWN = {
  message: "Connection to web-1 is down \n\nhttp://localhost:8090/system/abc",
  title: "Connection to web-1 is down 🔴",
};
const BESZEL_TEST = {
  message: "This is a notification from Beszel.\n\nhttp://localhost:8090",
  title: "Test Alert",
};

describe("the down service template behind the webhook route", () => {
  it("starts a run for each new alert, and none for a recovery or a repeat", async () => {
    const hub = await webhookFixture();
    try {
      const template = WORKFLOW_TEMPLATES.find(({ id }) => id === "down-service");
      assert.ok(template !== undefined);
      const filled = fillWorkflowTemplate(template, {
        DAEMON: TEST_DAEMON_SLUG,
        CWD: "/workspace",
        REPOSITORY: "acme/webapp",
        CONNECTION: "acme-github",
        SERVICE_HOST: "shop.example.com",
      });
      assert.equal(filled.status, "ok");
      const store = new OrganizationTriggerStore(
        hub.database,
        "webhook-a",
        acceptingAgentValidator(),
      );
      const saved = await store.save({
        yaml: filled.status === "ok" ? filled.yaml : "",
        userId: "webhook-owner",
      });
      const monitor = await hub.createKey(["events:send"], { actor: "monitor" });
      const send = async (body: object) => {
        const response = await hub.send("down-service", body, { secret: monitor.secret });
        assert.ok(response.ok, await response.clone().text());
        return z
          .object({ triggerRunId: z.string().optional(), status: z.string().optional() })
          .parse(await response.json());
      };

      assert.equal((await send(KUMA_UP)).status, "filtered");
      const runs: string[] = [];
      for (const body of [KUMA_DOWN, KUMA_TEST, BESZEL_DOWN, BESZEL_TEST]) {
        const { triggerRunId } = await send(body);
        assert.ok(triggerRunId !== undefined, body.message);
        runs.push(triggerRunId);
        const run = await hub.database.findTriggerRunById(triggerRunId);
        assert.equal(run?.prompt, body.message);
        assert.deepEqual(run.inputs, {
          status: "down",
          monitor: "monitor" in body ? body.monitor : "beszel",
          title: "title" in body ? body.title : "alert",
        });
      }
      // A repeat is not bad input: every way of sending it says it was skipped.
      const answer = z.object({ status: z.literal("skipped"), reason: z.string() });
      const skipped = { status: "skipped", reason: "Skipped: down-service is busy" };
      const repeat = () =>
        hub.send("down-service", KUMA_DOWN, { secret: monitor.secret, deliveryKey: "again" });
      const first = await repeat();
      assert.equal(first.status, 202);
      assert.deepEqual(answer.parse(await first.json()), skipped);
      const redelivered = await repeat();
      assert.equal(redelivered.status, 200);
      assert.deepEqual(answer.parse(await redelivered.json()), skipped);

      const dispatcher = await hub.createKey(["runs:dispatch"], { actor: "monitor" });
      const project = await hub.runtime.query<{ slug: string }>(
        "select slug from projects where id = $1",
        [saved.runtimeProjectId],
      );
      const manual = await hub.application.publicApi.handle(
        new Request("http://hub.test/api/v1/manual-runs", {
          method: "POST",
          headers: {
            authorization: `Bearer ${dispatcher.secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            projectSlug: project.rows[0]?.slug,
            trigger: "down-service",
            deliveryKey: "by-hand",
            input: "monitor=shop title=alert check it",
          }),
        }),
      );
      assert.equal(manual.status, 200, await manual.clone().text());
      assert.deepEqual(answer.parse(await manual.json()), skipped);

      // Run the first alert's run again, once it has ended and a later one holds its place.
      await hub.runtime.query(
        "update trigger_runs set status = 'failed', completed_at = now() where id = $1",
        [runs[0]],
      );
      await send(KUMA_DOWN);
      const rerun = await hub.application.publicApi.handle(
        new Request(`http://hub.test/api/v1/runs/${runs[0]}/rerun`, {
          method: "POST",
          headers: { authorization: `Bearer ${dispatcher.secret}` },
        }),
      );
      assert.equal(rerun.status, 202, await rerun.clone().text());
      assert.deepEqual(answer.parse(await rerun.json()), skipped);
    } finally {
      await hub.close();
    }
  }, 120_000);
});
