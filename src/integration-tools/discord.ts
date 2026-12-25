import type { REST } from "discord.js";
import type { Database } from "../db/types.js";
import { discordLatest, discordPost, discordRead } from "./contracts.js";
import { discordHttp } from "./discord-http.js";
import { latestDiscord, postDiscord, readDiscord } from "./discord-operations.js";
import { DiscordScope } from "./discord-scope.js";
import { discordId } from "./grants.js";
import { IntegrationToolError, ownedConnection, type IntegrationToolHandler } from "./http.js";

const DISCORD_TOOL_TIMEOUT_MS = 25_000;

export function createDiscordIntegrationTools(
  database: Database,
  appId: string,
  rest: REST,
): IntegrationToolHandler {
  return async ({ name, organizationId, grant, args }) => {
    const connection = await ownedConnection(database, "discord", {
      appId,
      organizationId,
      slug: grant.connection,
    });
    const deadline = AbortSignal.timeout(DISCORD_TOOL_TIMEOUT_MS);
    const scope = new DiscordScope(
      discordHttp(rest, deadline),
      discordId.parse(connection.guildId),
      grant,
    );
    switch (name) {
      case "discord_list_channels":
        return { channels: await Promise.all(grant.channels.map(scope.baseChannel)) };
      case "discord_read":
        return readDiscord(scope, discordRead.parse(args));
      case "discord_latest":
        return latestDiscord(scope, discordLatest.parse(args), deadline);
      case "discord_post":
        return postDiscord(scope, discordPost.parse(args));
      default:
        throw new IntegrationToolError("Unknown Discord tool.");
    }
  };
}
