// Provider calls carry client secrets and tokens, so a redirect must fail the call
// instead of being followed. A redirect mode in init is kept; one set on a Request
// input is not visible here, so pass init.redirect when calling with a Request.
export function outboundFetch<Input>(
  request: (input: Input, init: RequestInit) => Promise<Response>,
): (input: Input, init?: RequestInit) => Promise<Response> {
  return (input, init) => request(input, { ...init, redirect: init?.redirect ?? "error" });
}
