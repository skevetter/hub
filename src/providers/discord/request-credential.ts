import { z } from "zod";
import type { Database } from "../../db/types.js";
import type { RequestTarget, RequestToken } from "../../workflows/request-credentials.js";
import type { ProviderRequestCredential } from "../registration.js";

const HOST = "discord.com";
const CHANNEL_PATH =
  /^\/api\/v10\/channels\/([0-9]{1,20})(?:\/threads|\/messages(?:\/[0-9]{1,20}(?:\/threads)?)?)?$/u;
const GUILD_PATH = /^\/api\/v10\/guilds\/([0-9]{1,20})(?:\/channels|\/threads\/active)?$/u;
const ChannelSchema = z.object({ guild_id: z.string().optional() });
const BodySchema = z.record(z.string(), z.json());

export const DISCORD_REQUEST_PATHS_MESSAGE =
  "a Discord connection reaches only /api/v10/channels/{id}, its messages and threads, and /api/v10/guilds/{id}, its channels and active threads";

/**
 * One bot serves every connected server, so its token is limited here to the connection's own
 * server: the path must name that server or one of its channels, and the body must not point at a
 * message elsewhere.
 */
export function discordRequestCredential(input: {
  database: Pick<Database, "organizationConnectionUsage">;
  botToken: string;
  fetch?: typeof fetch | undefined;
}): ProviderRequestCredential {
  const send = input.fetch ?? fetch;

  const channelGuild = async (channelId: string) => {
    const response = await send(`https://${HOST}/api/v10/channels/${channelId}`, {
      headers: { authorization: `Bot ${input.botToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Discord did not show that channel (HTTP ${String(response.status)})`);
    }
    return ChannelSchema.parse(await response.json()).guild_id;
  };

  return {
    hosts: [HOST],
    async issue(organizationId, slug, target): Promise<RequestToken> {
      const usage = await input.database.organizationConnectionUsage(organizationId);
      const connection = usage.discord.find(
        (candidate) => candidate.organizationId === organizationId && candidate.slug === slug,
      );
      if (connection === undefined) throw new Error(`discord connection is unavailable: ${slug}`);
      const jsonBody = checkedBody(target);
      const guildId =
        GUILD_PATH.exec(target.url.pathname)?.[1] ??
        (await targetChannelGuild(target, channelGuild));
      if (guildId !== connection.guildId) {
        throw new Error(`discord connection ${slug} cannot reach another server`);
      }
      return { token: input.botToken, ...(jsonBody === undefined ? {} : { jsonBody }) };
    },
  };
}

async function targetChannelGuild(
  target: RequestTarget,
  channelGuild: (channelId: string) => Promise<string | undefined>,
) {
  const channelId = CHANNEL_PATH.exec(target.url.pathname)?.[1];
  if (channelId === undefined) throw new Error(DISCORD_REQUEST_PATHS_MESSAGE);
  return channelGuild(channelId);
}

/** Re-serialized, so Discord reads exactly the keys that were checked. */
function checkedBody({ body }: RequestTarget): string | undefined {
  if (body === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("a Discord request body must be a JSON object");
  }
  const object = BodySchema.safeParse(parsed);
  if (!object.success) throw new Error("a Discord request body must be a JSON object");
  if ("message_reference" in object.data) {
    // A forward copies another channel's message, which may belong to another server.
    throw new Error("message_reference is not allowed with a Discord connection");
  }
  return JSON.stringify(object.data);
}
