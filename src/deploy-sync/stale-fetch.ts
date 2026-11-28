import { createMiddleware } from "@tanstack/react-start";

import { BUILD_HEADER, BUILD_ID, STALE_HEADER } from "./build-id.js";
import { markStale } from "./stale-store.js";

/** A server that names another build, or calls this one stale, means the tab is out of date. */
export function answersForAnotherBuild(response: Response): boolean {
  if (response.headers.get(STALE_HEADER) === "1") return true;
  const server = response.headers.get(BUILD_HEADER);
  return server !== null && server !== BUILD_ID;
}

export async function buildAwareFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set(BUILD_HEADER, BUILD_ID);
  const response = await fetch(input, { ...init, headers });
  if (answersForAnotherBuild(response)) markStale();
  return response;
}

export const buildAwareClientMiddleware = createMiddleware({ type: "function" }).client(
  ({ next }) => next({ fetch: buildAwareFetch }),
);
