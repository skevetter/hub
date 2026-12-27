import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import type { AuthServer } from "../auth/server.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { AlertDashboard } from "./dashboard.js";
import { alertMessage } from "./message.js";
import { createRunNotifier } from "./notify.js";
import { alertErrorMessage } from "./notifier.js";
import { createAlertSender, type Alert } from "./send.js";
import type { DailySummary } from "./summary.js";

const address = "https://api.telegram.org/bot123:fake-token/sendMessage?chat_id=123";
const destination = { type: "webhook" as const, url: address };
const summary: DailySummary = {
  runs: {
    total: 0,
    finished: 0,
    didNotFinish: 0,
    rejected: 0,
    canceled: 0,
    running: 0,
  },
  testRuns: 0,
  costUsd: 0,
  runsWithoutCost: 0,
  didNotFinish: [],
  topSpend: [],
  approvalsWaiting: 0,
  pausedTriggers: [],
  daemons: [],
};

function fakeSender() {
  const bodies: { text: string; content: string; event: string }[] = [];
  const send = createAlertSender({
    registrations: [],
    sendRequest: async (request) => {
      bodies.push(
        z
          .object({ text: z.string(), content: z.string(), event: z.string() })
          .parse(JSON.parse(request.body ?? "")),
      );
      return { status: 200, contentType: "", body: "", truncated: false };
    },
  });
  return { send, bodies };
}

async function dashboard(send: (alert: Alert) => Promise<void>, role: "owner" | "member") {
  const database = await createTestDatabase({
    memberships: [
      {
        userId: "user",
        organizationId: "org",
        organizationName: "A < B & C > D",
        organizationSlug: "org",
        membershipId: "membership",
        role,
      },
    ],
  });
  await database.alerts.saveDestination("org", destination, new Date());
  const auth: AuthServer = {
    handle: () => Promise.reject(new Error("unused")),
    resources: () => Promise.reject(new Error("unused")),
    resolveOrganizationAccess: () => Promise.reject(new Error("unused")),
    resolveAccount: async () => ({
      session: { id: "session", activeOrganizationId: "org" },
      account: { id: "user", name: "User", email: "user@example.com" },
      isInstanceOperator: false,
    }),
    rejectCookieMutation: () => undefined,
    close: async () => undefined,
  };
  return new AlertDashboard({
    auth,
    database,
    send,
    baseUrl: undefined,
    permissionAlerts: false,
  });
}

const request = new Request("https://hub.example/settings");

async function webhookBody(url: string) {
  const { send, bodies } = fakeSender();
  await send({
    organizationId: "org",
    destination: { type: "webhook", url },
    subject: { kind: "test", organizationName: "org" },
    message: { text: "<a> & b", url: "https://hub.example/?a=1&b=2" },
  });
  const [body] = bodies;
  assert(body);
  return body;
}

describe("webhook text", () => {
  it.each([
    "https://api.telegram.org/bot123/sendMessage",
    "https://API.TELEGRAM.ORG:443/bot123/sendMessage",
  ])("sends text as written to %s", async (url) => {
    const body = await webhookBody(url);
    assert.equal(body.text, "<a> & b\nhttps://hub.example/?a=1&b=2");
  });
  it("escapes Telegram text when parse_mode requests HTML", async () => {
    const body = await webhookBody(
      "https://api.telegram.org/bot123/sendMessage?chat_id=123&parse_mode=hTmL",
    );
    assert.equal(body.text, "&lt;a&gt; &amp; b\nhttps://hub.example/?a=1&amp;b=2");
  });

  it.each([
    "https://api.telegram.org.evil.example/path",
    "https://notapi.telegram.org/path",
    "https://example.com/api.telegram.org",
  ])("keeps Slack escaping for %s", async (url) => {
    const body = await webhookBody(url);
    assert.equal(body.text, "&lt;a&gt; &amp; b\nhttps://hub.example/?a=1&amp;b=2");
    assert.equal(body.content, "<a> & b\nhttps://hub.example/?a=1&b=2");
  });

  it("sends alert and scheduled summary text without Slack escaping", async () => {
    const { send, bodies } = fakeSender();
    const common = {
      organizationSlug: "org",
      organizationName: "A < B & C > D",
    };
    const subjects = [
      {
        ...common,
        kind: "run_failed" as const,
        subjectId: "run",
        name: "<task> & test",
      },
      { ...common, kind: "daily_summary" as const, summary },
    ];
    for (const subject of subjects) {
      const message = alertMessage(subject, undefined);
      await send({ organizationId: "org", destination, subject, message });
      assert.equal(bodies.at(-1)?.text, message.text);
      assert.match(message.text, /<.*&.*>/u);
    }
  });

  it("sends notify steps and Send now through the same destination", async () => {
    const { send, bodies } = fakeSender();
    const notify = createRunNotifier({
      store: {
        readProjectDestination: async () => ({
          destination,
          organizationSlug: "org",
          organizationName: "org",
        }),
      },
      send,
    });
    await notify({
      organizationId: "org",
      projectId: "project",
      runId: "run",
      triggerName: "trigger",
      text: "<notify> & text",
    });
    assert.equal(bodies[0]?.text, "<notify> & text");
    assert.deepEqual(await (await dashboard(send, "owner")).sendSummary(request, "org"), {
      sent: true,
    });
    assert.match(String(bodies[1]?.text), /A < B & C > D/u);
    assert.equal(bodies[1]?.event, "daily_summary");
  });

  it("refuses settings to members and removes addresses from delivery errors", async () => {
    const { send } = fakeSender();
    await assert.rejects((await dashboard(send, "member")).settings(request, "org"));
    assert.equal(
      (await (await dashboard(send, "owner")).settings(request, "org")).destination?.type,
      "webhook",
    );
    const error = new Error(`Failed to send to ${address}`);
    assert.equal(alertErrorMessage(error), "Failed to send to [address]");
    const failing = await dashboard(async () => {
      throw error;
    }, "owner");
    const result = await failing.sendSummary(request, "org");
    assert.deepEqual(result, {
      sent: false,
      reason: "Failed to send to [address]",
    });
  });
});
