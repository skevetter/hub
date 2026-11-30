import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, type RegisteredRouter } from "@tanstack/react-router";
import { routeTree } from "../routeTree.gen.js";
import { loaderRedirect } from "./router-redirect.js";

const MAX_REDIRECTS = 3;

export interface LoadedRoute {
  router: RegisteredRouter;
  queryClient: QueryClient;
}

/**
 * One server request for a path. A router built in tests is a server router: it reports a loader
 * redirect and does not navigate, so the redirect is followed with a fresh router, as a browser
 * would request the new address.
 */
export async function loadRoute(path: string, hops = 0): Promise<LoadedRoute> {
  const queryClient = new QueryClient();
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient },
  });
  await router.load();
  const next = loaderRedirect(router)?.options.href;
  if (next === undefined) return { router, queryClient };
  if (hops >= MAX_REDIRECTS) throw new Error(`Too many redirects from ${path}`);
  return loadRoute(next, hops + 1);
}
