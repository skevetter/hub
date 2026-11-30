import { isNotFound, isRedirect, notFound } from "@tanstack/react-router";
import { createMiddleware, createServerOnlyFn } from "@tanstack/react-start";
import { reportFailure } from "./failures/index.js";
import { isSafeRouteMessage, referenceIn, withReference } from "./failures/reference.js";

const GENERIC_MESSAGE = "The request could not be completed.";

const reportOnServer = createServerOnlyFn(
  (error: Error): string =>
    reportFailure(error, { operation: "server_function.error", component: "server_function" })
      .requestId,
);

function publicMessage(source: Error, report: (error: Error) => string): string {
  if (isSafeRouteMessage(source.message)) return source.message;
  return withReference(GENERIC_MESSAGE, referenceIn(source.message) ?? report(source));
}

/**
 * A server function serializes whatever it throws into the response, and the default serializer
 * keeps an Error's message and any string or object as is. Redacted diagnostics of the original go
 * to the log under a reference, and the caller gets a generic Error. Redirects and responses are
 * how a handler answers on purpose, so they pass through. A not-found result is rebuilt so that
 * extra fields on a plain object cannot ride along.
 */
export function publicServerFunctionError(
  error: unknown,
  report: (error: Error) => string,
): unknown {
  if (error instanceof Response || isRedirect(error)) return error;
  if (isNotFound(error)) return notFound();
  const source =
    error instanceof Error
      ? error
      : new Error("A server function threw a value that is not an Error.", { cause: error });
  return new Error(publicMessage(source, report));
}

export const serverFunctionErrorMiddleware = createMiddleware({ type: "function" }).server(
  async ({ next }) => {
    try {
      return await next();
    } catch (error) {
      throw publicServerFunctionError(error, reportOnServer);
    }
  },
);
