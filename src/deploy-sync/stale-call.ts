import { BUILD_HEADER, BUILD_ID, STALE_HEADER, STALE_MESSAGE, loggable } from "./build-id.js";

const MISSING_FUNCTION = "Server function info not found for ";

/** The id an open tab asked for, when the error is exactly the unknown-function error. */
export function missingServerFunctionId(error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.message.startsWith(MISSING_FUNCTION)) return undefined;
  return error.message.slice(MISSING_FUNCTION.length);
}

function staleResponse(): Response {
  return new Response(STALE_MESSAGE, {
    status: 409,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      [BUILD_HEADER]: BUILD_ID,
      [STALE_HEADER]: "1",
    },
  });
}

function hasResponse(value: unknown): value is { response: Response } {
  return (
    typeof value === "object" &&
    value !== null &&
    "response" in value &&
    value.response instanceof Response
  );
}

function nameBuildOn(response: Response): Response {
  try {
    response.headers.set(BUILD_HEADER, BUILD_ID);
    return response;
  } catch {
    // Headers of a redirect or error reply are read-only, so the reply is copied.
    const copy = Object.assign(new Response(response.body, response), response);
    copy.headers.set(BUILD_HEADER, BUILD_ID);
    return copy;
  }
}

/**
 * Start copies headers set with `setResponseHeader` onto successful replies only, so a 405 or any
 * other non-2xx answer would reach the tab without the build. Name it on the reply itself, in
 * place when it can be, because Start reads fields it keeps on its own redirect replies.
 */
export function withBuildHeader<T>(result: T): T {
  if (!hasResponse(result) || result.response.headers.has(BUILD_HEADER)) return result;
  const named = nameBuildOn(result.response);
  return named === result.response ? result : { ...result, response: named };
}

export interface StaleCallFields {
  staleFunctionId: string;
  clientBuild: string;
  serverBuild: string;
}

interface GuardOptions<T> {
  request: Request;
  handlerType: "serverFn" | "router";
  next: () => T | PromiseLike<T>;
  nameBuild: () => void;
  warn: (fields: StaleCallFields) => void;
}

/**
 * A tab opened before a deploy or rollback can call a server function this build does not have.
 * That is expected after every release, so it answers 409 and logs a warning rather than a 500 and
 * an error. Every other failure passes through unchanged. The server-only pieces come in as
 * arguments so this file stays importable from client code.
 */
export async function guardServerFunction<T>(options: GuardOptions<T>): Promise<T | Response> {
  const { request, handlerType, next, nameBuild, warn } = options;
  if (handlerType !== "serverFn") return next();
  nameBuild();
  try {
    return withBuildHeader(await next());
  } catch (error) {
    const functionId = missingServerFunctionId(error);
    if (functionId === undefined) throw error;
    warn({
      staleFunctionId: loggable(functionId),
      clientBuild: loggable(request.headers.get(BUILD_HEADER)),
      serverBuild: BUILD_ID,
    });
    return staleResponse();
  }
}
