import assert from "node:assert/strict";
import { isNotFound, notFound, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { toCrossJSONAsync } from "seroval";
import { describe, it } from "vitest";
import {
  publicServerFunctionError,
  serverFunctionErrorMiddleware,
} from "./server-function-errors.js";
import { runWithStartContext } from "@tanstack/start-storage-context";
import { defaultSerovalDeserializerPlugins } from "@tanstack/router-core/ssr/server";

const SECRET = "internal-host-hunter2";
const REFERENCE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const GENERIC = `The request could not be completed. If it happens again, quote reference ${REFERENCE} when reporting it.`;

function reportOnce(reported: Error[]): (error: Error) => string {
  return (error) => {
    reported.push(error);
    return REFERENCE;
  };
}

async function wire(value: unknown): Promise<string> {
  const plugins = defaultSerovalDeserializerPlugins;
  return JSON.stringify(await toCrossJSONAsync(value, { refs: new Map(), plugins }));
}

interface BuiltServerFunction {
  __executeServer(options: unknown): Promise<unknown>;
}

function isBuilt(value: unknown): value is BuiltServerFunction {
  return (
    typeof value === "function" &&
    "__executeServer" in value &&
    typeof value.__executeServer === "function"
  );
}

// The build step normally splits a handler into a client stub and the server body. Without it,
// both are passed by hand, as the compiled call does.
function throwing(value: unknown): BuiltServerFunction {
  const builder = createServerFn({ method: "POST" }).middleware([serverFunctionErrorMiddleware]);
  const built: unknown = Reflect.apply(builder.handler, builder, [
    () => undefined,
    () => {
      throw value;
    },
  ]);
  assert.ok(isBuilt(built));
  return built;
}

// Runs the function the way the request handler does, and returns what it would serialize.
async function serverError(value: unknown): Promise<unknown> {
  const context = {
    startOptions: {},
    contextAfterGlobalMiddlewares: {},
    request: new Request("http://hub.test/_serverFn/x"),
  };
  const fn = throwing(value);
  const outcome: unknown = await Reflect.apply(runWithStartContext, undefined, [
    context,
    () => fn.__executeServer({ data: undefined }),
  ]);
  assert.ok(typeof outcome === "object" && outcome !== null && "error" in outcome);
  return outcome.error;
}

describe("server function errors", () => {
  it("shows the default serializer would send the thrown value as is", async () => {
    assert.match(await wire(SECRET), /hunter2/u);
    assert.match(await wire({ dsn: SECRET }), /hunter2/u);
    assert.match(await wire(new Error(SECRET)), /hunter2/u);
  });

  it.each([
    ["a string", SECRET],
    ["a plain object", { dsn: SECRET, nested: { token: "t0ken" } }],
    ["an Error whose message names a host", new Error(`connect ECONNREFUSED ${SECRET}`)],
    ["an Error with a cause", new Error("query failed", { cause: new Error(SECRET) })],
  ])("sends %s as a generic Error with a reference", async (_name, value) => {
    const reported: Error[] = [];
    const result = publicServerFunctionError(value, reportOnce(reported));
    assert.ok(result instanceof Error);
    assert.equal(result.message, GENERIC);
    assert.equal(result.cause, undefined);
    assert.equal(reported.length, 1);
    const body = await wire(result);
    assert.doesNotMatch(body, /hunter2|t0ken|ECONNREFUSED|query failed/u);
    assert.match(body, /could not be completed/u);
  });

  it("keeps the original under the reference for the log", () => {
    const reported: Error[] = [];
    publicServerFunctionError({ dsn: SECRET }, reportOnce(reported));
    assert.deepEqual(reported[0]?.cause, { dsn: SECRET });
  });

  it("does not report an error that already carries a reference", () => {
    const reported: Error[] = [];
    const earlier = `Hub could not load this. If it happens again, quote reference ${REFERENCE} when reporting it.`;
    const result = publicServerFunctionError(new Error(earlier), reportOnce(reported));
    assert.ok(result instanceof Error);
    assert.equal(result.message, GENERIC);
    assert.equal(reported.length, 0);
  });

  it("keeps the one message that is safe to show", () => {
    const result = publicServerFunctionError(new Error("Organization unavailable."), () => {
      throw new Error("must not be reported");
    });
    assert.ok(result instanceof Error);
    assert.equal(result.message, "Organization unavailable.");
  });

  it("passes redirects, not-found results and responses through", () => {
    const never = () => assert.fail("must not be reported");
    const moved = redirect({ to: "/" });
    const response = new Response("conflict", { status: 409 });
    assert.equal(publicServerFunctionError(moved, never), moved);
    assert.equal(publicServerFunctionError(response, never), response);
    assert.ok(isNotFound(publicServerFunctionError(notFound(), never)));
  });

  it("drops extra fields from a not-found object", async () => {
    const forged = { isNotFound: true, dsn: SECRET };
    const result = publicServerFunctionError(forged, () => assert.fail("must not be reported"));
    assert.ok(isNotFound(result));
    assert.doesNotMatch(await wire(result), /hunter2/u);
  });

  it.each([
    ["a string", SECRET],
    ["a plain object", { dsn: SECRET }],
    ["an Error with a cause", new Error("query failed", { cause: SECRET })],
  ])("turns %s thrown by a real server function into a generic Error", async (_name, value) => {
    const error = await serverError(value);
    assert.ok(error instanceof Error);
    assert.match(error.message, /^The request could not be completed\./u);
    assert.doesNotMatch(await wire(error), /hunter2|query failed/u);
  });
});
