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
    return await next();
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
