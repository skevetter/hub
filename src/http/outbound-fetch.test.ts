import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { outboundFetch, outboundSameOriginFetch } from "./outbound-fetch.js";

function recordingFetch() {
  const inits: Array<RequestInit | undefined> = [];
  const request: typeof fetch = (_input, init) => {
    inits.push(init);
    return Promise.resolve(new Response("{}"));
  };
  return { request, inits };
}

describe("outboundFetch", () => {
  it("refuses redirects by default and keeps the other options", async () => {
    const { request, inits } = recordingFetch();
    const signal = AbortSignal.timeout(1_000);

    await outboundFetch(request)("https://example.test/a", { method: "POST", signal });

    assert.equal(inits[0]?.redirect, "error");
    assert.equal(inits[0]?.method, "POST");
    assert.equal(inits[0]?.signal, signal);
  });

  it("refuses redirects when no options are passed", async () => {
    const { request, inits } = recordingFetch();

    await outboundFetch(request)("https://example.test/a");

    assert.equal(inits[0]?.redirect, "error");
  });

  it("keeps headers and a followed redirect mode the caller chose", async () => {
    const { request, inits } = recordingFetch();
    const headers = new Headers({ authorization: "Bearer token" });

    await outboundFetch(request)("https://example.test/a", { headers, redirect: "follow" });

    assert.equal(inits[0]?.headers, headers);
    assert.equal(inits[0]?.redirect, "follow");
  });

  it("keeps a redirect mode the caller chose", async () => {
    const { request, inits } = recordingFetch();

    await outboundFetch(request)("https://example.test/a", { redirect: "manual" });

    assert.equal(inits[0]?.redirect, "manual");
  });
});

const source = "https://api.example.test/repos/acme/old";
const authorization = "Bearer installation-token-canary";
const bodyCanary = "request-body-canary";
const queryCanary = "query-canary";
const fragmentCanary = "fragment-canary";
const locationSuffix = `?q=${queryCanary}#${fragmentCanary}`;
const post = { method: "POST", body: bodyCanary, headers: { authorization } };

function inputUrl(input: RequestInfo | URL): URL {
  return new URL(input instanceof Request ? input.url : input);
}

function redirectingFetch(status: number, location?: string) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const headers = location === undefined ? {} : { location };
  const response = new Response(null, { status, headers });
  const fetcher = outboundSameOriginFetch(async (input, init) => {
    calls.push({ url: inputUrl(input).href, init });
    return calls.length === 1 ? response : new Response(null, { status: 204 });
  });
  return { calls, fetcher, response };
}

async function assertRedactedRejection(request: Promise<Response>, message: string) {
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, message);
    for (const canary of [authorization, bodyCanary, queryCanary, fragmentCanary]) {
      assert.equal(error.message.includes(canary), false);
    }
    return true;
  });
}

describe("outboundSameOriginFetch", () => {
  it.each([301, 302, 303])("follows a same-origin %i for GET", async (status) => {
    const { calls, fetcher } = redirectingFetch(status, "./renamed");
    const headers = { authorization };

    assert.equal(
      (await fetcher(source, { method: "GET", headers, redirect: "follow" })).status,
      204,
    );
    assert.deepEqual(calls, [
      { url: source, init: { method: "GET", headers, redirect: "manual" } },
      {
        url: "https://api.example.test/repos/acme/renamed",
        init: { method: "GET", headers, redirect: "manual" },
      },
    ]);
  });

  it("follows a same-origin redirect for HEAD without changing the method", async () => {
    const { calls, fetcher } = redirectingFetch(303, "/repositories/42");

    assert.equal((await fetcher(source, { method: "HEAD" })).status, 204);
    assert.equal(calls[1]?.init?.method, "HEAD");
  });

  it("preserves headers and the method carried by a Request input", async () => {
    const requests: Request[] = [];
    const fetcher = outboundSameOriginFetch(async (input, init) => {
      requests.push(new Request(input, init));
      return requests.length === 1
        ? new Response(null, { status: 301, headers: { location: "/repositories/42" } })
        : new Response(null, { status: 204 });
    });

    await fetcher(new Request(source, { method: "HEAD", headers: { authorization } }));

    assert.equal(requests[1]?.url, "https://api.example.test/repositories/42");
    assert.equal(requests[1]?.method, "HEAD");
    assert.equal(requests[1]?.headers.get("authorization"), authorization);
  });

  it.each([307, 308])("replays a same-origin %i for POST", async (status) => {
    const target = "https://api.example.test/repositories/42";
    const { calls, fetcher } = redirectingFetch(status, target);

    assert.equal((await fetcher(source, post)).status, 204);
    assert.deepEqual(calls, [
      { url: source, init: { ...post, redirect: "manual" } },
      { url: target, init: { ...post, redirect: "manual" } },
    ]);
  });

  it.each([301, 302, 303, 307, 308])("refuses a cross-origin %i", async (status) => {
    const { calls, fetcher } = redirectingFetch(status, `//other.example.test/${locationSuffix}`);

    await assertRedactedRejection(fetcher(source, post), "Cross-origin redirect refused");
    assert.equal(calls.length, 1);
  });

  it.each([
    ["HTTPS downgrade", "http://api.example.test/", "Cross-origin redirect refused"],
    ["port change", "https://api.example.test:8443/", "Cross-origin redirect refused"],
    ["trailing-dot host", "https://api.example.test./", "Cross-origin redirect refused"],
    ["IP-literal host", "https://127.0.0.1/", "Cross-origin redirect refused"],
    ["userinfo", "https://user:pass@api.example.test/", "Invalid redirect target"],
    ["invalid URL", "https://[bad]/", "Invalid redirect target"],
  ])("refuses a Location with %s", async (_label, target, message) => {
    const { calls, fetcher } = redirectingFetch(307, `${target}${locationSuffix}`);

    await assertRedactedRejection(fetcher(source, post), message);
    assert.equal(calls.length, 1);
  });

  it("follows a Location whose hostname differs only by case", async () => {
    const { calls, fetcher } = redirectingFetch(307, "https://API.Example.TEST/renamed");

    assert.equal((await fetcher(source, post)).status, 204);
    assert.deepEqual(
      calls.map(({ url }) => url),
      [source, "https://api.example.test/renamed"],
    );
  });

  it("returns a 301 without a Location unchanged", async () => {
    const { calls, fetcher, response } = redirectingFetch(301);

    assert.equal(await fetcher(source), response);
    assert.equal(calls.length, 1);
  });

  it.each([301, 302, 303])("refuses a %i without a Location for DELETE", async (status) => {
    const { calls, fetcher } = redirectingFetch(status);

    await assert.rejects(fetcher(source, { method: "DELETE" }), {
      message: "Redirect would change the request method",
    });
    assert.equal(calls.length, 1);
  });

  it.each([300, 304, 305, 306])("returns a %i with a Location unchanged", async (status) => {
    const { calls, fetcher, response } = redirectingFetch(status, "/repositories/42");

    assert.equal(await fetcher(source), response);
    assert.equal(calls.length, 1);
  });

  it.each([301, 302, 303])("refuses a same-origin %i for POST", async (status) => {
    const { calls, fetcher } = redirectingFetch(status, `/repositories/42${locationSuffix}`);

    await assertRedactedRejection(
      fetcher(source, post),
      "Redirect would change the request method",
    );
    assert.equal(calls.length, 1);
  });

  it.each([307, 308])("replays a binary body on %i", async (status) => {
    const body = new Uint8Array([1, 2, 3]);
    const { calls, fetcher } = redirectingFetch(status, "/repositories/42");

    assert.equal((await fetcher(source, { method: "POST", body })).status, 204);
    assert.equal(calls[1]?.init?.body, body);
  });

  it.each([
    ["a Blob", () => new Blob(["x"])],
    ["FormData", () => new FormData()],
    ["URLSearchParams", () => new URLSearchParams({ a: "b" })],
  ])("refuses to replay %s", async (_label, makeBody) => {
    const { calls, fetcher } = redirectingFetch(307, "/repositories/42");

    await assert.rejects(fetcher(source, { method: "POST", body: makeBody() }), {
      message: "Redirect requires a replayable request body",
    });
    assert.equal(calls.length, 1);
  });

  it("refuses to replay a streaming body", async () => {
    const { calls, fetcher } = redirectingFetch(307, "/repositories/42");

    await assert.rejects(fetcher(source, { method: "POST", body: new ReadableStream() }), {
      message: "Redirect requires a replayable request body",
    });
    assert.equal(calls.length, 1);
  });

  it("refuses to replay a Request input with a body", async () => {
    const { calls, fetcher } = redirectingFetch(307, `/repositories/42${locationSuffix}`);

    await assertRedactedRejection(
      fetcher(new Request(source, post)),
      "Redirect requires a replayable request body",
    );
    assert.equal(calls.length, 1);
  });

  it("does not send a second request if aborted between hops", async () => {
    const controller = new AbortController();
    const sent: string[] = [];
    const reason = new Error("Caller aborted");
    const fetcher = outboundSameOriginFetch(async (input, init) => {
      init?.signal?.throwIfAborted();
      sent.push(inputUrl(input).href);
      controller.abort(reason);
      return new Response(null, { status: 307, headers: { location: "/repositories/42" } });
    });

    await assert.rejects(fetcher(source, { signal: controller.signal }), {
      message: reason.message,
    });
    assert.deepEqual(sent, [source]);
  });

  it("follows at most three hops", async () => {
    const paths: string[] = [];
    const fetcher = outboundSameOriginFetch(async (input) => {
      paths.push(inputUrl(input).pathname);
      return new Response(null, { status: 307, headers: { location: `/hop/${paths.length}` } });
    });

    await assert.rejects(fetcher(source), { message: "Too many redirects" });
    assert.deepEqual(paths, ["/repos/acme/old", "/hop/1", "/hop/2", "/hop/3"]);
  });

  it("refuses a cross-origin Location on the third redirect", async () => {
    const paths: string[] = [];
    const fetcher = outboundSameOriginFetch(async (input) => {
      paths.push(inputUrl(input).pathname);
      const location =
        paths.length < 3 ? `/hop/${paths.length}` : `//other.example.test/${locationSuffix}`;
      return new Response(null, { status: 307, headers: { location } });
    });

    await assertRedactedRejection(fetcher(source, post), "Cross-origin redirect refused");
    assert.deepEqual(paths, ["/repos/acme/old", "/hop/1", "/hop/2"]);
  });
});
