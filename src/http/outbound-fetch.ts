// Provider calls carry client secrets and tokens, so a redirect must fail the call
// instead of being followed. A redirect mode in init is kept; one set on a Request
// input is not visible here, so pass init.redirect when calling with a Request.
export function outboundFetch<Input>(
  request: (input: Input, init: RequestInit) => Promise<Response>,
): (input: Input, init?: RequestInit) => Promise<Response> {
  return (input, init) => request(input, { ...init, redirect: init?.redirect ?? "error" });
}

const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUSES.has(status);
}

/**
 * Follows redirects that stay on the same origin and refuses the rest. A caller that asks for
 * `redirect: "manual"` gets the redirect back unfollowed and decides what to do with its target.
 */
export function outboundSameOriginFetch(request: typeof fetch): typeof fetch {
  return async (input, init) => {
    const options = { ...init, redirect: "manual" } as const;
    let current = input;
    for (let hops = 0; ; hops++) {
      const response = await request(current, options);
      if (response.redirected) {
        discardRedirectBody(response);
        throw new Error("Unexpected followed redirect");
      }
      const location = isRedirectStatus(response.status) ? response.headers.get("location") : null;
      if (location === null || init?.redirect === "manual")
        return refuseUnfollowedMethodChange(response, current, options);

      discardRedirectBody(response);
      if (hops >= MAX_REDIRECT_HOPS) throw new Error("Too many redirects");
      const target = sameOriginRedirect(current, location);
      validateRedirectReplay(current, options, response.status);
      current = current instanceof Request ? new Request(target, current) : target.href;
    }
  };
}

function discardRedirectBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function sameOriginRedirect(input: RequestInfo | URL, location: string): URL {
  const source = new URL(input instanceof Request ? input.url : input);
  const target = URL.parse(location, source);
  if (target === null || target.username !== "" || target.password !== "")
    throw new Error("Invalid redirect target");
  if (!["http:", "https:"].includes(target.protocol) || target.origin !== source.origin)
    throw new Error("Cross-origin redirect refused");
  return target;
}

function requestMethod(input: RequestInfo | URL, init: RequestInit): string {
  const original = input instanceof Request ? input : undefined;
  return (init.method ?? original?.method ?? "GET").toUpperCase();
}

function changesMethod(method: string, status: number): boolean {
  return status < 307 && !["GET", "HEAD"].includes(method);
}

// A 301, 302 or 303 answer to a write is not a result even without a Location, and
// callers that only check for a 2xx or 3xx status would take it as success.
function refuseUnfollowedMethodChange(
  response: Response,
  input: RequestInfo | URL,
  init: RequestInit,
): Response {
  if (
    isRedirectStatus(response.status) &&
    changesMethod(requestMethod(input, init), response.status)
  ) {
    discardRedirectBody(response);
    throw new Error("Redirect would change the request method");
  }
  return response;
}

function validateRedirectReplay(input: RequestInfo | URL, init: RequestInit, status: number): void {
  if (changesMethod(requestMethod(input, init), status))
    throw new Error("Redirect would change the request method");
  const body = init.body ?? (input instanceof Request ? input.body : undefined);
  if (!isReplayable(body)) throw new Error("Redirect requires a replayable request body");
}

function isReplayable(body: BodyInit | null | undefined): boolean {
  return (
    body == null ||
    typeof body === "string" ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  );
}
