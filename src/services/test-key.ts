import type { StoredKeys } from "../stored-keys/keys.js";
import type { SendRequest } from "../workflows/http-request.js";
import { resolveRequestHeaders } from "../workflows/request-credentials.js";
import { authHeaders, type ServiceDefinition } from "./catalog.js";

const TIMEOUT_MS = 10_000;

/** Only the status leaves Hub. The body of the answer is neither returned nor kept. */
export type KeyTestResult =
  | { outcome: "answered"; status: number }
  | { outcome: "unreachable"; host: string };

/** Sends a service's check with a stored key, resolved and limited as in a request step. */
export async function sendKeyCheck(input: {
  service: ServiceDefinition;
  keyName: string;
  url: URL;
  organizationId: string;
  storedKeys: StoredKeys;
  send: SendRequest;
}): Promise<KeyTestResult> {
  const { service, url, organizationId, storedKeys } = input;
  const { headers, release } = await resolveRequestHeaders({
    credentials: {
      key: (_, name, target) => storedKeys.revealForOrganization(organizationId, name, target),
      token: () => Promise.reject(new Error("a key test uses no connection")),
    },
    projectId: "",
    target: { method: "GET", url, body: undefined },
    headers: { ...authHeaders(service, input.keyName), ...service.extraHeaders },
  });
  try {
    const response = await input.send({
      method: "GET",
      url,
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { outcome: "answered", status: response.status };
  } catch {
    return { outcome: "unreachable", host: url.host };
  } finally {
    await release();
  }
}
