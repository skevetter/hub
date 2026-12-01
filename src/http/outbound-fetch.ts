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
      if (location === null) return response;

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

function validateRedirectReplay(input: RequestInfo | URL, init: RequestInit, status: number): void {
  const original = input instanceof Request ? input : undefined;
  const method = (init.method ?? original?.method ?? "GET").toUpperCase();
  if (status < 307 && !["GET", "HEAD"].includes(method))
    throw new Error("Redirect would change the request method");
  const body = init.body ?? original?.body;
  if (!isReplayable(body)) throw new Error("Redirect requires a replayable request body");
}

function isReplayable(body: BodyInit | null | undefined): boolean {
  return (
    body == null ||
    typeof body === "string" ||
    body instanceof Blob ||
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  );
}
