// Provider calls carry client secrets and tokens, so a redirect must fail the call
// instead of being followed. A caller can still pass its own redirect mode.
export function outboundFetch<Input>(
  request: (input: Input, init: RequestInit) => Promise<Response>,
): (input: Input, init?: RequestInit) => Promise<Response> {
  return (input, init) => request(input, { ...init, redirect: init?.redirect ?? "error" });
}
