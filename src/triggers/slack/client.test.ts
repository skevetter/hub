import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { classifyFailure, retryAdvice } from "../../failures/index.js";
import { nextTerminalNotificationAttempt } from "../../workflows/terminal-notification-retry.js";
import { createSlackBotClient, SlackApiError } from "./client.js";

const REACTION = {
  organizationId: "org-1",
  teamId: "T1",
  channelId: "C1",
  messageTs: "1.1",
  name: "eyes",
};

function slackErrorClient(error: string) {
  return createSlackBotClient({
    tokenForWorkspace: async () => "xoxb-secret",
    fetch: async () => Response.json({ ok: false, error }),
  });
}

describe("Slack Web API client", () => {
  it("looks up an authored username with the workspace bot token", async () => {
    let request: RecordedRequest | undefined;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        request = recordRequest(input, init);
        return Response.json({ ok: true, user: { name: "operator" } });
      },
    });

    assert.equal(
      await client.lookupUserName?.({ organizationId: "org-1", teamId: "T1", userId: "U1" }),
      "operator",
    );
    assert.deepEqual(request, {
      url: "https://slack.com/api/users.info?user=U1",
      method: "GET",
      authorization: "Bearer xoxb-secret",
      contentType: null,
      body: undefined,
    });
  });

  it("resolves the workspace token internally and checks Slack's ok field", async () => {
    const requests: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    const authorities: Array<[string, string]> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: (organizationId, teamId) => {
        authorities.push([organizationId, teamId]);
        return Promise.resolve(
          organizationId === "org-1" && teamId === "T1" ? "xoxb-secret" : undefined,
        );
      },
      fetch: async (input, init) => {
        requests.push({
          url: requestUrl(input),
          authorization: new Headers(init?.headers).get("authorization"),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Response.json({ ok: true });
      },
    });
    await client.sendMessage({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1.1",
      content: "Hi",
    });
    assert.deepEqual(authorities, [["org-1", "T1"]]);
    assert.deepEqual(requests, [
      {
        url: "https://slack.com/api/chat.postMessage",
        authorization: "Bearer xoxb-secret",
        body: { channel: "C1", thread_ts: "1.1", text: "Hi" },
      },
    ]);

    const rejected = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () => Promise.resolve(Response.json({ ok: false, error: "ratelimited" })),
    });
    await assert.rejects(
      () =>
        rejected.addReaction({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "eyes",
        }),
      /Slack API ratelimited/u,
    );
  });

  it("settles a reaction Slack reports as already in the wanted state", async () => {
    for (const error of ["already_reacted", "message_not_found", "channel_not_found"]) {
      await slackErrorClient(error).addReaction(REACTION);
    }
    for (const error of ["no_reaction", "message_not_found", "channel_not_found"]) {
      await slackErrorClient(error).removeReaction(REACTION);
    }
  });

  it("keeps failing on a Slack answer that does not match the reaction call", async () => {
    await assert.rejects(
      () => slackErrorClient("no_reaction").addReaction(REACTION),
      /no_reaction/u,
    );
    await assert.rejects(
      () => slackErrorClient("already_reacted").removeReaction(REACTION),
      /already_reacted/u,
    );
    await assert.rejects(
      () => slackErrorClient("not_in_channel").addReaction(REACTION),
      /not_in_channel/u,
    );
    await assert.rejects(
      () =>
        slackErrorClient("already_reacted").sendMessage({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          threadTs: "1.1",
          content: "Hi",
        }),
      /already_reacted/u,
    );
  });

  it("carries Slack's error string as the code of a failed call", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () => Promise.resolve(Response.json({ ok: false, error: "not_in_channel" })),
    });

    await assert.rejects(
      () =>
        client.addReaction({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "eyes",
        }),
      (error) => error instanceof SlackApiError && error.code === "not_in_channel",
    );
  });

  it("fails closed without making a request when workspace ownership does not match", async () => {
    let fetches = 0;
    const client = createSlackBotClient({
      tokenForWorkspace: (organizationId, teamId) =>
        Promise.resolve(organizationId === "org-b" && teamId === "T1" ? "token-b" : undefined),
      fetch: () => {
        fetches += 1;
        return Promise.resolve(Response.json({ ok: true }));
      },
    });

    await assert.rejects(
      () =>
        client.removeReaction({
          organizationId: "org-a",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "eyes",
        }),
      /not connected/u,
    );
    assert.equal(fetches, 0);
  });

  it("aborts a Slack API call that does not respond before its deadline", async () => {
    let requestSignal: AbortSignal | undefined;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      requestTimeoutMs: 5,
      fetch: (_input, init) => {
        const signal = init?.signal;
        assert(signal instanceof AbortSignal);
        requestSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });

    await assert.rejects(
      () =>
        client.addReaction({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "hourglass_flowing_sand",
        }),
      { name: "TimeoutError" },
    );
    assert.equal(requestSignal?.aborted, true);
  });

  it("keeps the root with the latest 49 preceding Slack replies, oldest first", async () => {
    const requests: Array<{ method: string; url: string; body: BodyInit | null | undefined }> = [];
    const messages = [
      { ts: "1700000000.000000", text: "root request", user: "UROOT" },
      ...Array.from({ length: 455 }, (_, index) => {
        const sequence = index + 1;
        return {
          ts: `1700000000.${String(sequence).padStart(6, "0")}`,
          text: `reply-${sequence}`,
          ...(sequence === 455 ? { bot_id: "B455" } : { user: `U${sequence}` }),
        };
      }),
    ];
    const pageSize = 100;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push({
          method: init?.method ?? "GET",
          url: requestUrl(input),
          body: init?.body,
        });
        const cursor = new URL(requestUrl(input)).searchParams.get("cursor");
        const page = cursor === null ? 0 : Number(cursor.replace("page-", ""));
        const current = messages.slice(page * pageSize, (page + 1) * pageSize);
        return Response.json({
          ok: true,
          messages: current,
          response_metadata:
            (page + 1) * pageSize < messages.length
              ? { next_cursor: `page-${page + 1}` }
              : { next_cursor: "" },
        });
      },
    });

    const hydrated = await client.readThreadMessages?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000000",
      beforeTs: "1700000000.000456",
    });

    assert(hydrated);
    assert.equal(hydrated.messages.length, 50);
    assert.equal(hydrated.messages[0]?.content, "root request");
    assert.equal(hydrated.messages[1]?.content, "reply-407");
    assert.equal(hydrated.messages.at(-1)?.content, "reply-455");
    assert.deepEqual(hydrated.messages.at(-1)?.author, { id: "B455" });
    assert.equal(hydrated.complete, true);
    assert.equal(requests.length, 5);
    assert.deepEqual(
      requests.map(({ method, body }) => ({ method, body })),
      Array.from({ length: 5 }, () => ({ method: "GET", body: undefined })),
    );
    const firstRequest = new URL(requests[0]!.url);
    assert.equal(firstRequest.searchParams.get("channel"), "C1");
    assert.equal(firstRequest.searchParams.get("ts"), "1700000000.000000");
    assert.equal(firstRequest.searchParams.get("latest"), "1700000000.000456");
    assert.equal(firstRequest.searchParams.get("inclusive"), "false");
    assert.equal(firstRequest.searchParams.get("limit"), "100");
    assert.deepEqual(
      requests.map(({ url }) => new URL(url).searchParams.get("cursor")),
      [null, "page-1", "page-2", "page-3", "page-4"],
    );
  });

  it("keeps earlier Slack replies when a later page is rate-limited", async () => {
    let requests = 0;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () => {
        requests += 1;
        return requests === 1
          ? Response.json({
              ok: true,
              messages: [
                { ts: "1700000000.000000", text: "root request", user: "UROOT" },
                { ts: "1700000000.000001", text: "reply-1", user: "U1" },
                { ts: "1700000000.000002", text: "reply-2", user: "U2" },
              ],
              response_metadata: { next_cursor: "next-page" },
            })
          : Response.json({ ok: false, error: "ratelimited" });
      },
    });

    const hydrated = await client.readThreadMessages?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000000",
      beforeTs: "1700000000.000003",
    });

    assert.deepEqual(
      hydrated?.messages.map((message) => message.content),
      ["root request", "reply-1", "reply-2"],
    );
    assert.equal(hydrated?.complete, false);
    assert.equal(requests, 2);
  });

  it("rejects Slack thread context when the API omits its root", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () =>
        Promise.resolve(
          Response.json({
            ok: true,
            messages: [{ ts: "1700000000.000001", text: "reply-1", user: "U1" }],
          }),
        ),
    });
    await assert.rejects(
      () =>
        client.readThreadMessages!({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          threadTs: "1700000000.000000",
          beforeTs: "1700000000.000002",
        }),
      /thread root unavailable/u,
    );
  });

  it("keeps Slack file credentials and private URLs inside the client", async () => {
    const requests: RecordedRequest[] = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push(recordRequest(input, init));
        if (requestUrl(input).startsWith("https://slack.com/api/files.info?")) {
          return Response.json({
            ok: true,
            file: {
              id: "F1",
              url_private_download: "https://files.slack.com/files-pri/T1-F1/download/image.png",
            },
          });
        }
        return new Response("slack-image-bytes", {
          headers: { "content-type": "image/png", etag: '"file-1"' },
        });
      },
    });

    const response = await client.downloadAttachment?.({
      organizationId: "org-1",
      teamId: "T1",
      fileId: "F1",
    });

    assert.equal(await response?.text(), "slack-image-bytes");
    assert.deepEqual(requests, [
      {
        url: "https://slack.com/api/files.info?file=F1",
        method: "GET",
        authorization: "Bearer xoxb-secret",
        contentType: null,
        body: undefined,
      },
      {
        url: "https://files.slack.com/files-pri/T1-F1/download/image.png",
        method: "GET",
        authorization: "Bearer xoxb-secret",
        contentType: null,
        body: undefined,
      },
    ]);
  });
});

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

interface RecordedRequest {
  url: string;
  method: string | undefined;
  authorization: string | null;
  contentType: string | null;
  body: unknown;
}

function recordRequest(input: RequestInfo | URL, init: RequestInit | undefined): RecordedRequest {
  const headers = new Headers(init?.headers);
  return {
    url: requestUrl(input),
    method: init?.method,
    authorization: headers.get("authorization"),
    contentType: headers.get("content-type"),
    body: init?.body ?? undefined,
  };
}

it("accepts Slack extension fields and stops on a repeated replies cursor", async () => {
  const cursors: Array<string | null> = [];
  const client = createSlackBotClient({
    tokenForWorkspace: () => Promise.resolve("test-token"),
    fetch: (input) => {
      const cursor = new URL(requestUrl(input)).searchParams.get("cursor");
      cursors.push(cursor);
      const message =
        cursor === null
          ? { ts: "1.0", files: [{ id: "F1", future_file_field: true }], future_message_field: 1 }
          : { ts: "2.0", text: "reply" };
      return Promise.resolve(
        Response.json({
          ok: true,
          messages: [message],
          future_response_field: true,
          response_metadata: { next_cursor: "page" },
        }),
      );
    },
  });
  const thread = await client.readThreadMessages?.({
    organizationId: "org",
    teamId: "team",
    channelId: "channel",
    threadTs: "1.0",
    beforeTs: "3.0",
  });

  assert.deepEqual(cursors, [null, "page"]);
  assert.equal(thread?.complete, false);
  assert.deepEqual(thread?.messages[0]?.attachments, [
    { id: "F1", filename: "F1", contentType: null, size: null },
  ]);
});

describe("Slack failure advice", () => {
  it.each([
    ["not_in_channel", false],
    ["missing_scope", false],
    ["invalid_auth", false],
    ["account_inactive", false],
    ["token_revoked", false],
    ["is_archived", false],
    ["internal_error", true],
    ["fatal_error", true],
  ] as const)("tells callers whether %s can succeed on retry", async (code, retryable) => {
    const client = createSlackBotClient({
      tokenForWorkspace: async () => "xoxb-test",
      fetch: async () => Response.json({ ok: false, error: code }),
    });
    await assert.rejects(client.addReaction(REACTION), (error: unknown) => {
      assert.ok(error instanceof SlackApiError);
      assert.equal(retryAdvice(error).retryable, retryable);
      return true;
    });
  });

  it.each([
    [401, "authentication"],
    [403, "forbidden"],
    [408, "timeout"],
    [429, "rateLimited"],
  ] as const)("classifies HTTP %d", async (status, kind) => {
    const client = createSlackBotClient({
      tokenForWorkspace: async () => "xoxb-test",
      fetch: async (_input, init) => {
        assert.equal(init?.redirect, "error");
        return new Response(null, { status, headers: { "retry-after": "30" } });
      },
    });
    await assert.rejects(client.addReaction(REACTION), (error: unknown) => {
      assert.equal(classifyFailure(error), kind);
      assert.deepEqual(
        retryAdvice(error),
        status === 408 || status === 429
          ? { retryable: true, retryAfterMs: 30_000 }
          : { retryable: false },
      );
      return true;
    });
  });

  it.each([
    ["Wed, 05 Aug 2026 14:00:00 GMT", true],
    ["Wednesday, 05-Aug-26 14:00:00 GMT", true],
    ["Wed Aug  5 14:00:00 2026", true],
    ["Wed, 05 Aug 2026 12:00:30 GMT", false],
    ["Wednesday, 05-Aug-26 12:00:30 GMT", false],
    ["Wed Aug  5 12:00:30 2026", false],
  ] as const)("uses HTTP 429 Retry-After %s for settlement", async (header, abandon) => {
    const now = new Date("2026-08-05T12:00:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now.getTime());
    try {
      const client = createSlackBotClient({
        tokenForWorkspace: async () => "xoxb-test",
        fetch: async () => new Response(null, { status: 429, headers: { "retry-after": header } }),
      });
      await assert.rejects(client.addReaction(REACTION), (error: unknown) => {
        assert.ok(error instanceof SlackApiError);
        assert.deepEqual(
          nextTerminalNotificationAttempt(error, 1, now),
          abandon
            ? { abandon: true }
            : { abandon: false, retryAt: new Date(now.getTime() + 30_000) },
        );
        return true;
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("does not retry a disconnected workspace", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: async () => undefined,
      fetch: async () => assert.fail("no request should be sent"),
    });
    await assert.rejects(client.addReaction(REACTION), (error: unknown) => {
      assert.match(String(error), /Slack workspace is not connected/u);
      assert.deepEqual(retryAdvice(error), { retryable: false });
      return true;
    });
  });
});
