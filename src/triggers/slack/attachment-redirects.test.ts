import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createSlackBotClient } from "./client.js";

const FILE_URL = "https://files.slack.com/files-pri/T1-F1/download/image.png";

interface RecordedRequest {
  url: string;
  authorization: string | null;
  redirect: RequestRedirect | undefined;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

function downloadThrough(handler: (url: string) => Response) {
  const requests: RecordedRequest[] = [];
  const client = createSlackBotClient({
    tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
    fetch: async (input, init) => {
      const url = requestUrl(input);
      if (url.startsWith("https://slack.com/api/files.info?")) {
        return Response.json({ ok: true, file: { id: "F1", url_private_download: FILE_URL } });
      }
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
      });
      return handler(url);
    },
  });
  const download = () => {
    if (client.downloadAttachment === undefined) throw new Error("no downloadAttachment");
    return client.downloadAttachment({ organizationId: "org-1", teamId: "T1", fileId: "F1" });
  };
  return { requests, download };
}

function redirectTo(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

describe("Slack attachment redirects", () => {
  it("follows redirects between Slack hosts and sends the token on each hop", async () => {
    const { requests, download } = downloadThrough((url) =>
      url === FILE_URL
        ? redirectTo("https://slack.com/files/T1/F1/image.png", 307)
        : new Response("bytes"),
    );

    const response = await download();

    assert.equal(await response.text(), "bytes");
    assert.deepEqual(
      requests.map((request) => [request.url, request.authorization, request.redirect]),
      [
        [FILE_URL, "Bearer xoxb-secret", "manual"],
        ["https://slack.com/files/T1/F1/image.png", "Bearer xoxb-secret", "manual"],
      ],
    );
  });

  it("resolves a relative redirect against the current Slack URL", async () => {
    const { requests, download } = downloadThrough((url) =>
      url === FILE_URL ? redirectTo("/files-pri/T1-F1/other.png", 301) : new Response("bytes"),
    );

    await download();

    assert.equal(requests[1]?.url, "https://files.slack.com/files-pri/T1-F1/other.png");
  });

  it.each([
    ["another host", "https://attacker.example/steal"],
    ["a lookalike host", "https://files.slack.com.attacker.example/steal"],
    ["a credentialed lookalike", "https://files.slack.com@attacker.example/steal"],
    ["a plain http downgrade", "http://files.slack.com/files-pri/T1-F1/download/image.png"],
    ["a protocol-relative host", "//attacker.example/steal"],
    ["a non-default port", "https://files.slack.com:444/files-pri/T1-F1/download/image.png"],
  ])("refuses a redirect to %s without sending the token", async (_name, location) => {
    const { requests, download } = downloadThrough(() => redirectTo(location));

    await assert.rejects(download(), /invalid attachment URL/u);

    assert.deepEqual(
      requests.map((request) => request.url),
      [FILE_URL],
    );
  });

  it("refuses a redirect with no location", async () => {
    const { download } = downloadThrough(() => new Response(null, { status: 302 }));

    await assert.rejects(download(), /redirect has no location/u);
  });

  it("stops after three redirects", async () => {
    const { requests, download } = downloadThrough(() => redirectTo(FILE_URL));

    await assert.rejects(download(), /redirected too many times/u);

    assert.equal(requests.length, 4);
  });

  it("does not follow the location of a response that is not a redirect", async () => {
    const { requests, download } = downloadThrough(() =>
      redirectTo("https://attacker.example/x", 304),
    );

    const response = await download();

    assert.equal(response.status, 304);
    assert.equal(requests.length, 1);
  });

  it("returns a non-redirect error response to the caller unchanged", async () => {
    const { download } = downloadThrough(() => new Response("gone", { status: 404 }));

    const response = await download();

    assert.equal(response.status, 404);
  });
});
