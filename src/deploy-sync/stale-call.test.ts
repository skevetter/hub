import assert from "node:assert/strict";
import { isRedirect, redirect } from "@tanstack/react-router";
import { describe, it, vi } from "vitest";
import { BUILD_HEADER, BUILD_ID, STALE_HEADER, STALE_MESSAGE } from "./build-id.js";
import { guardServerFunction, missingServerFunctionId, withBuildHeader } from "./stale-call.js";

type Handler = "serverFn" | "router";

function setup(handlerType: Handler, next: () => Promise<unknown>, clientBuild?: string) {
  const headers = clientBuild === undefined ? {} : { [BUILD_HEADER]: clientBuild };
  const request = new Request("http://hub.test/_serverFn/abc", { method: "POST", headers });
  const nameBuild = vi.fn();
  const warn = vi.fn();
  const result = guardServerFunction({ request, handlerType, next, nameBuild, warn });
  return { result, nameBuild, warn };
}

describe("missingServerFunctionId", () => {
  it("reads the id from the exact unknown-function error", () => {
    assert.equal(
      missingServerFunctionId(new Error("Server function info not found for abc_1")),
      "abc_1",
    );
  });

  it("ignores every other error", () => {
    assert.equal(
      missingServerFunctionId(new Error("Server function module not resolved for abc")),
      undefined,
    );
    assert.equal(missingServerFunctionId(new Error("boom")), undefined);
    assert.equal(missingServerFunctionId("Server function info not found for abc"), undefined);
  });
});

describe("guardServerFunction", () => {
  it("answers 409 and warns once for an unknown function id, with the client text cleaned", async () => {
    const next = () => Promise.reject(new Error('Server function info not found for ab"c\nd'));
    const { result, nameBuild, warn } = setup("serverFn", next, 'old build "x"');

    const response = await result;

    assert.ok(response instanceof Response);
    assert.equal(response.status, 409);
    assert.equal(response.headers.get(STALE_HEADER), "1");
    assert.equal(response.headers.get(BUILD_HEADER), BUILD_ID);
    assert.equal(await response.text(), STALE_MESSAGE);
    assert.equal(nameBuild.mock.calls.length, 1);
    assert.deepEqual(warn.mock.calls, [
      [{ staleFunctionId: "ab_c_d", clientBuild: "old_build__x_", serverBuild: BUILD_ID }],
    ]);
  });

  it("names its build on a normal server function response", async () => {
    const answer = { ok: true };
    const { result, nameBuild, warn } = setup("serverFn", () => Promise.resolve(answer));
    assert.equal(await result, answer);
    assert.equal(nameBuild.mock.calls.length, 1);
    assert.equal(warn.mock.calls.length, 0);
  });

  it("rethrows any other error unchanged and does not log it", async () => {
    const failure = new Error("Server function module not resolved for abc");
    const { result, warn } = setup("serverFn", () => Promise.reject(failure));
    await assert.rejects(result, (thrown) => thrown === failure);
    assert.equal(warn.mock.calls.length, 0);
  });

  it("leaves page requests alone, even when they fail the same way", async () => {
    const failure = new Error("Server function info not found for abc");
    const { result, nameBuild } = setup("router", () => Promise.reject(failure));
    await assert.rejects(result, (thrown) => thrown === failure);
    assert.equal(nameBuild.mock.calls.length, 0);
  });
});

describe("withBuildHeader", () => {
  it("names the build on a non-2xx reply and keeps its status, body and headers", async () => {
    const reply = new Response("expected GET method. Got POST", {
      status: 405,
      headers: { Allow: "GET" },
    });
    const result = withBuildHeader({ request: "kept", response: reply });

    assert.equal(result.request, "kept");
    assert.equal(result.response.status, 405);
    assert.equal(result.response.headers.get("Allow"), "GET");
    assert.equal(result.response.headers.get(BUILD_HEADER), BUILD_ID);
    assert.equal(await result.response.text(), "expected GET method. Got POST");
  });

  it("works on a reply whose headers cannot be changed", () => {
    const result = withBuildHeader({ response: Response.redirect("http://hub.test/", 302) });
    assert.equal(result.response.headers.get(BUILD_HEADER), BUILD_ID);
  });

  it("leaves a reply that already names a build, and results without a reply, alone", () => {
    const named = { response: new Response("", { headers: { [BUILD_HEADER]: "x" } }) };
    assert.equal(withBuildHeader(named), named);
    const bare = { context: {} };
    assert.equal(withBuildHeader(bare), bare);
  });

  it("keeps a TanStack redirect a redirect, with its destination", () => {
    const original = redirect({ to: "/" });
    const result = withBuildHeader({ response: original });

    assert.equal(result.response.headers.get(BUILD_HEADER), BUILD_ID);
    assert.ok(isRedirect(result.response));
    assert.equal(result.response.status, 307);
    assert.deepEqual(Reflect.get(result.response, "options"), Reflect.get(original, "options"));
  });

  it("keeps extra fields when a read-only reply has to be copied", () => {
    const readOnly = Object.assign(Response.redirect("http://hub.test/", 302), {
      options: { to: "/" },
    });
    const result = withBuildHeader({ response: readOnly });

    assert.equal(result.response.headers.get(BUILD_HEADER), BUILD_ID);
    assert.deepEqual(Reflect.get(result.response, "options"), { to: "/" });
  });
});
