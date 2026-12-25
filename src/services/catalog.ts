import { GITLAB } from "./definitions/gitlab.js";
import { JIRA } from "./definitions/jira.js";
import { NOTION } from "./definitions/notion.js";
import { PAGERDUTY } from "./definitions/pagerduty.js";
import { SENTRY } from "./definitions/sentry.js";
import { TRELLO } from "./definitions/trello.js";
import type { ServiceDefinition } from "./types.js";

export type { ServiceAction, ServiceDefinition, ServiceRequest } from "./types.js";

export const SERVICES: readonly ServiceDefinition[] = [
  GITLAB,
  JIRA,
  NOTION,
  PAGERDUTY,
  SENTRY,
  TRELLO,
];

export function findService(id: string): ServiceDefinition | undefined {
  return SERVICES.find((service) => service.id === id);
}

interface SavedKey {
  name: string;
  hosts: readonly string[];
}

/** The customer's own host among a key's, for a service which has one. */
export function ownHostOf(
  service: ServiceDefinition,
  hosts: readonly string[],
): string | undefined {
  const suffix = service.ownHost?.suffix;
  return suffix === undefined ? undefined : hosts.find((host) => host.endsWith(suffix));
}

function placed(service: ServiceDefinition, text: string, hosts: readonly string[]): string {
  const host = ownHostOf(service, hosts);
  return service.ownHost === undefined || host === undefined
    ? text
    : text.replaceAll(service.ownHost.placeholder, host);
}

/** The service a stored key can be tested against, judged by its name and hosts. */
export function serviceForKey(key: SavedKey): ServiceDefinition | undefined {
  return SERVICES.find(
    (service) => service.keyName === key.name && checkUrl(service, key) !== null,
  );
}

/** Null when the key's hosts do not reach the service's check. */
export function checkUrl(service: ServiceDefinition, key: Pick<SavedKey, "hosts">): URL | null {
  if (service.check === undefined) return null;
  const url = new URL(placed(service, service.check.url, key.hosts));
  return key.hosts.includes(url.host) ? url : null;
}

/** The header which carries a stored key, as a trigger writes it. */
export function authHeaders(service: ServiceDefinition, keyName: string): Record<string, string> {
  const { name, format } = service.authHeader;
  return { [name]: format.replace("{key}", `\${{ paseo.keys.${keyName} }}`) };
}

/** The request step an action inserts. A saved key fills in the customer's own host. */
export function actionRequest(
  service: ServiceDefinition,
  actionId: string,
  hosts: readonly string[] = [],
) {
  const action = service.actions.find(({ id }) => id === actionId);
  if (action === undefined) throw new Error(`${service.name} has no action ${actionId}`);
  const { method, url, headers, body } = action.request;
  return {
    method,
    url: placed(service, url, hosts),
    headers: {
      ...authHeaders(service, service.keyName),
      ...service.extraHeaders,
      ...headers,
    },
    ...(body === undefined ? {} : { body: structuredClone(body) }),
  };
}
