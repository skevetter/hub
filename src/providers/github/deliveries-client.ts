import { z } from "zod";
import { signGitHubAppJwt } from "../../auth/github.js";
import { GITHUB_APP_PERMISSION_VOCABULARY } from "../../config/github-authority.js";

const DELIVERIES_URL = "https://api.github.com/app/hook/deliveries";
const TIMEOUT_MS = 10_000;

const DeliverySchema = z.object({
  id: z.string(),
  guid: z.string(),
  delivered_at: z.string(),
  redelivery: z.boolean(),
  status_code: z.number(),
  event: z.string(),
  installation_id: z.number().nullable(),
});

/** One attempt GitHub made to send an event to the App's webhook. */
export interface GitHubDelivery {
  id: string;
  guid: string;
  deliveredAt: Date;
  redelivery: boolean;
  statusCode: number;
  event: string;
  installationId: number | null;
}

export interface GitHubDeliveriesApi {
  /** Attempts newest first; `cursor` continues from the page before. */
  list(cursor?: string, signal?: AbortSignal): Promise<GitHubDeliveryPage>;
  redeliver(id: string, signal?: AbortSignal): Promise<void>;
}

interface GitHubDeliveryPage {
  deliveries: GitHubDelivery[];
  cursor?: string | undefined;
}

export function createGitHubDeliveriesApi(app: {
  appId: string;
  privateKey: string;
  fetch?: typeof fetch | undefined;
}): GitHubDeliveriesApi {
  const send = async (url: URL, method: "GET" | "POST", signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const response = await (app.fetch ?? fetch)(url, {
      method,
      redirect: "error",
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${signGitHubAppJwt(app.appId, app.privateKey)}`,
        "user-agent": "paseo-hub",
        "x-github-api-version": GITHUB_APP_PERMISSION_VOCABULARY.apiVersion,
      },
    });
    if (!response.ok)
      throw new Error(`GitHub deliveries request failed with status ${response.status}`);
    return response;
  };
  return {
    async list(cursor, signal) {
      const url = new URL(DELIVERIES_URL);
      url.searchParams.set("per_page", "100");
      if (cursor !== undefined) url.searchParams.set("cursor", cursor);
      const response = await send(url, "GET", signal);
      return {
        deliveries: parseDeliveries(await response.text()),
        cursor: nextCursor(response.headers.get("link")),
      };
    },
    async redeliver(id, signal) {
      await send(new URL(`${DELIVERIES_URL}/${encodeURIComponent(id)}/attempts`), "POST", signal);
    },
  };
}

/** Delivery ids pass 2^53, so they are quoted before parsing to keep every digit. */
function parseDeliveries(body: string): GitHubDelivery[] {
  const exact: unknown = JSON.parse(body.replace(/"id"\s*:\s*(\d+)/g, '"id":"$1"'));
  return z
    .array(DeliverySchema)
    .parse(exact)
    .map((delivery) => ({
      id: delivery.id,
      guid: delivery.guid,
      deliveredAt: new Date(delivery.delivered_at),
      redelivery: delivery.redelivery,
      statusCode: delivery.status_code,
      event: delivery.event,
      installationId: delivery.installation_id,
    }));
}

function nextCursor(link: string | null): string | undefined {
  const next = link?.split(",").find((part) => part.includes('rel="next"'));
  const url = next === undefined ? undefined : /<([^>]+)>/.exec(next)?.[1];
  return url === undefined ? undefined : (new URL(url).searchParams.get("cursor") ?? undefined);
}
