import { z } from "zod";
import type { Database } from "../../db/types.js";
import { classifyFailure, parseRetryAfterMs, UpstreamFailure } from "../../failures/index.js";
import type { ProviderAlertSender } from "../registration.js";

const API = "https://discord.com/api/v10";
const ChannelSchema = z.object({ guild_id: z.string().optional() });

/**
 * One bot serves every connected server, so a channel is posted to only when it belongs to the
 * server of the organization's own connection.
 */
export function discordAlertSender(input: {
  database: Pick<Database, "organizationConnectionUsage">;
  botToken: string;
  fetch?: typeof fetch | undefined;
}): ProviderAlertSender {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const response = await (input.fetch ?? fetch)(`${API}${path}`, {
      ...init,
      headers: { authorization: `Bot ${input.botToken}`, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return response;
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), Date.now());
    throw new UpstreamFailure(
      `Discord answered HTTP ${String(response.status)}`,
      classifyFailure(response),
      retryAfterMs === undefined ? {} : { retryAfterMs },
    );
  };

  return {
    async send({ organizationId, connectionId, channelId, text }) {
      const usage = await input.database.organizationConnectionUsage(organizationId);
      const connection = usage.discord.find(
        (candidate) => candidate.organizationId === organizationId && candidate.id === connectionId,
      );
      if (connection === undefined) {
        throw new UpstreamFailure("That Discord connection is no longer there", "validation");
      }
      const channel = ChannelSchema.parse(await (await call(`/channels/${channelId}`)).json());
      if (channel.guild_id !== connection.guildId) {
        throw new UpstreamFailure("That channel is not in the connected server", "validation");
      }
      await call(`/channels/${channelId}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
      });
    },
  };
}
