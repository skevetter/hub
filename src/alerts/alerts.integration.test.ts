import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import {
  seedTerminalNotification,
  TERMINAL_TEST_ORG,
} from "../db/test-utils/terminal-notification.js";
import { UpstreamFailure } from "../failures/index.js";
import { discordAlertSender } from "../providers/discord/alert-sender.js";
import { AlertNotifier, DAEMON_OFFLINE_ALERT_MS } from "./notifier.js";
import { createAlertSender, type Alert } from "./send.js";

const ORGANIZATION = TERMINAL_TEST_ORG;
const HOOK = { type: "webhook" as const, url: "https://hooks.example.com/T0/secret" };

async function setup() {
  const database = await createTestDatabase({ organizationIds: [ORGANIZATION] });
  const runtime = testDatabaseRuntime(database);
  const sent: Alert[] = [];
  const failures: Error[] = [];
  let now = new Date();
  const notifier = new AlertNotifier({
    store: database.alerts,
    baseUrl: "https://hub.example.com",
    now: () => now,
    send: async (alert) => {
      const failure = failures.shift();
      if (failure !== undefined) throw failure;
      sent.push(alert);
    },
  });
  return {
    database,
    runtime,
    notifier,
    sent,
    failures,
    later: (ms: number) => {
      now = new Date(Date.now() + ms);
    },
    daemonOffline: async (disconnectedAt: Date, slug = "vps") => {
      const machineId = randomUUID();
      await runtime.query(
        "insert into machines (id, org_id, source, status) values ($1, $2, '{}', 'alive')",
        [machineId, ORGANIZATION],
      );
      await runtime.query(
        `insert into daemons (id, idempotency_key, enrollment_verifier, slug, machine_id,
           organization_id, server_id, daemon_public_key, credential_verifier, scopes, status,
           presence, disconnected_at)
         values ($1, $2, 'v', $3, $4, $5, 's', 'k', 'c', '[]', 'active', 'offline', $6)`,
        [randomUUID(), randomUUID(), slug, machineId, ORGANIZATION, disconnectedAt],
      );
    },
  };
}

describe("alerts", () => {
  it("sends nothing until a destination is saved, and nothing from before it", async () => {
    const { database, notifier, sent, later, daemonOffline } = await setup();
    await daemonOffline(new Date(Date.now() - 60_000));
    later(DAEMON_OFFLINE_ALERT_MS);
    await notifier.runOnce();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date());
    await notifier.runOnce();
    assert.equal(sent.length, 0);
  });

  it("sends one message with a link for a daemon that stays offline", async () => {
    const { database, notifier, sent, later, daemonOffline } = await setup();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date(Date.now() - 60_000));
    await daemonOffline(new Date());
    await notifier.runOnce();
    assert.equal(sent.length, 0, "a short disconnect is not an outage");

    later(DAEMON_OFFLINE_ALERT_MS + 1_000);
    await notifier.runOnce();
    await notifier.runOnce();
    assert.deepEqual(
      sent.map(({ message }) => message),
      [
        {
          text: `Daemon vps is offline. (${ORGANIZATION})`,
          url: `https://hub.example.com/o/${ORGANIZATION}/daemons`,
        },
      ],
    );
  });

  it("sends one message with a link for a failed run, under the trigger's own setting", async () => {
    const { database, runtime, notifier, sent } = await setup();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date(Date.now() - 60_000));
    const runId = await seedTerminalNotification(database, new Date());
    await notifier.runOnce();
    await notifier.runOnce();
    assert.deepEqual(
      sent.map(({ destination, message }) => ({ destination, message })),
      [
        {
          destination: HOOK,
          message: {
            text: `terminal did not finish: the run failed. (${ORGANIZATION})`,
            url: `https://hub.example.com/o/${ORGANIZATION}/activity/${runId}`,
          },
        },
      ],
    );

    // The run's project belongs to a trigger that sends nothing.
    const triggerId = randomUUID();
    const second = await seedTerminalNotification(database, new Date());
    await runtime.query(
      `insert into organization_triggers (id, organization_id, name, format, runtime_project_id)
       select $1, organization_id, 'quiet', 'single_run', project_id
         from trigger_runs where id = $2`,
      [triggerId, second],
    );
    await database.alerts.saveTriggerSetting(ORGANIZATION, triggerId, { mode: "off" }, new Date());
    await notifier.runOnce();
    assert.equal(sent.length, 1);
    assert.deepEqual(await database.alerts.readTriggerSetting(ORGANIZATION, triggerId), {
      mode: "off",
    });
  });

  it("says in the alert that a run was lost to an offline daemon", async () => {
    const { database, runtime, notifier, sent } = await setup();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date(Date.now() - 60_000));
    const runId = await seedTerminalNotification(database, new Date());
    await runtime.query(
      `update trigger_runs set status = 'timed_out',
         failure_reason = 'daemon vps was offline until the deadline' where id = $1`,
      [runId],
    );
    await notifier.runOnce();
    assert.equal(
      sent[0]?.message.text,
      `terminal did not finish: the run timed out. (${ORGANIZATION})\ndaemon vps was offline until the deadline`,
    );
  });

  it.each([
    [
      "failed",
      "model_authentication_failed",
      "The model service refused the sign-in or API key. Sign in again on the daemon or check the API key it uses.",
    ],
    [
      "timed_out",
      "model_never_answered",
      "The model never answered. Check the account's usage limit and that the model service is up.",
    ],
    ["failed", "SECRET raw error", ""],
  ])("sends the safe model explanation for %s (%s)", async (status, reason, words) => {
    const { database, runtime, notifier, sent } = await setup();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date(Date.now() - 60_000));
    const runId = await seedTerminalNotification(database, new Date());
    await runtime.query("update trigger_runs set status = $2, failure_reason = $3 where id = $1", [
      runId,
      status,
      reason,
    ]);
    await notifier.runOnce();
    const action = status === "failed" ? "failed" : "timed out";
    assert.equal(
      sent[0]?.message.text,
      `terminal did not finish: the run ${action}. (${ORGANIZATION})${words === "" ? "" : `\n${words}`}`,
    );
  });

  it("alerts once for a permission request nobody answered", async () => {
    const { database, runtime, notifier, sent, later } = await setup();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date(Date.now() - 60_000));
    const runId = await seedTerminalNotification(database, new Date());
    await runtime.query(
      "update trigger_runs set status = 'running', completed_at = null where id = $1",
      [runId],
    );
    const event = (seq: number, kind: string) =>
      runtime.query(
        `insert into run_timeline_events (trigger_run_id, organization_id, seq, kind, at, step_id)
         values ($1, $2, $3, $4, now(), 'work')`,
        [runId, ORGANIZATION, seq, kind],
      );
    await event(1, "permission_requested");
    await event(2, "permission_resolved");
    await event(3, "permission_requested");
    later(2 * 60_000);
    await notifier.runOnce();
    await notifier.runOnce();
    assert.deepEqual(
      sent.map(({ subject }) => subject.kind),
      ["run_needs_permission"],
    );
  });

  it("alerts once for a run waiting for approval, with what was asked", async () => {
    const { database, runtime, notifier, sent } = await setup();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date(Date.now() - 60_000));
    const runId = await seedTerminalNotification(database, new Date());
    await runtime.query(
      "update trigger_runs set status = 'running', completed_at = null where id = $1",
      [runId],
    );
    await runtime.query(
      `update workflow_step_runs
          set status = 'running', agent_execution_id = null, completed_at = null,
              started_at = now(), output = '{"wait":"approval","message":"Ship it?"}'
        where trigger_run_id = $1`,
      [runId],
    );
    await notifier.runOnce();
    await notifier.runOnce();
    assert.deepEqual(
      sent.map(({ subject }) => subject.kind),
      ["run_needs_approval"],
    );
    assert.match(sent[0]?.message.text ?? "", /is waiting for approval\.[\s\S]*Ship it\?/u);
  });

  it("retries a passing failure and reports the last one", async () => {
    const { database, notifier, sent, failures, later, daemonOffline } = await setup();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date(0));
    await daemonOffline(new Date(Date.now() - DAEMON_OFFLINE_ALERT_MS - 1_000));
    failures.push(new UpstreamFailure("The webhook answered HTTP 503", "upstreamUnavailable"));
    await notifier.runOnce();
    assert.equal(
      (await database.alerts.lastFailure(ORGANIZATION))?.message,
      "The webhook answered HTTP 503",
    );

    later(60 * 60_000);
    await notifier.runOnce();
    assert.equal(sent.length, 1);
    assert.equal(await database.alerts.lastFailure(ORGANIZATION), undefined);
  });

  it("gives up at once on a refusal, and drops queued alerts once turned off", async () => {
    const { database, notifier, sent, failures, later, daemonOffline } = await setup();
    await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date(0));
    await daemonOffline(new Date(Date.now() - DAEMON_OFFLINE_ALERT_MS - 1_000), "gone");
    failures.push(new UpstreamFailure("The webhook answered HTTP 404", "notFound"));
    await notifier.runOnce();
    later(60 * 60_000);
    await notifier.runOnce();
    assert.equal(sent.length, 0);

    await daemonOffline(new Date(Date.now() - DAEMON_OFFLINE_ALERT_MS - 1_000), "other");
    failures.push(new UpstreamFailure("try later", "upstreamUnavailable"));
    await notifier.runOnce();
    await database.alerts.saveDestination(ORGANIZATION, undefined, new Date());
    later(2 * 60 * 60_000);
    await notifier.runOnce();
    assert.equal(sent.length, 0);
  });
});

describe("alert senders", () => {
  it("posts to a webhook without letting a name become a mention", async () => {
    const requests: { url: string; body: string | undefined }[] = [];
    let status = 204;
    const send = createAlertSender({
      registrations: [],
      sendRequest: async (request) => {
        requests.push({ url: request.url.href, body: request.body });
        return { status, contentType: "", body: "", truncated: false };
      },
    });
    const alert: Alert = {
      organizationId: ORGANIZATION,
      destination: HOOK,
      subject: { kind: "test", organizationName: "Acme" },
      message: { text: "<!channel> failed", url: undefined },
    };
    await send(alert);
    assert.deepEqual(JSON.parse(requests[0]?.body ?? ""), {
      text: "&lt;!channel&gt; failed",
      content: "<!channel> failed",
      allowed_mentions: { parse: [] },
      event: "test",
    });

    status = 302;
    await assert.rejects(send(alert), { message: "The webhook answered HTTP 302" });
  });

  it("posts to Discord only in the connection's own server", async () => {
    const posted: string[] = [];
    const sender = discordAlertSender({
      botToken: "token",
      database: {
        organizationConnectionUsage: async () => ({
          github: [],
          slack: [],
          linear: [],
          discord: [
            {
              id: "connection",
              organizationId: ORGANIZATION,
              guildId: "1",
              slug: "discord",
              guildName: "Acme",
              providerApplicationId: null,
            },
          ],
        }),
      },
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (init?.method === "POST") posted.push(url.pathname);
        return Response.json({ guild_id: url.pathname.includes("/channels/10") ? "1" : "2" });
      },
    });
    const input = { organizationId: ORGANIZATION, connectionId: "connection", text: "failed" };
    await assert.rejects(sender.send({ ...input, channelId: "20" }), {
      message: "That channel is not in the connected server",
    });
    await sender.send({ ...input, channelId: "10" });
    assert.deepEqual(posted, ["/api/v10/channels/10/messages"]);
  });
});
