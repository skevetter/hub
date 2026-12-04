import { createHash } from "node:crypto";
import { SlackPickerCooldown } from "./picker-cooldown.js";
import type { SlackConnectionRecord } from "../../db/types.js";
import { isRecord, pickerRequest, pickerTeamName, type PickerApiOptions } from "./picker-api.js";
import type { SlackPickerChoices } from "./picker-types.js";

const TTL = 300_000;
const MAX_ENTRIES = 100;
const MAX_IN_FLIGHT = 32;
interface CacheEntry {
  expires: number;
  value: string;
}
interface ServiceOptions {
  fetch?: typeof fetch;
  now?: () => number;
}

type Channel = SlackPickerChoices["channels"][number];
function channelMarkers(channel: Record<string, unknown>): boolean {
  return (
    channel["is_im"] === false && channel["is_mpim"] === false && channel["is_archived"] === false
  );
}
function channelKind(channel: Record<string, unknown>, id: string): boolean {
  return (
    (id.startsWith("C") && channel["is_channel"] === true && channel["is_group"] === false) ||
    (id.startsWith("G") && channel["is_channel"] === false && channel["is_group"] === true)
  );
}
function allowedChannel(channel: Record<string, unknown>, result: SlackPickerChoices): boolean {
  const id = channel["id"];
  if (typeof id !== "string" || !channelMarkers(channel) || !channelKind(channel, id)) return false;
  if (channel["is_private"] === false) return result.publicChannels && id.startsWith("C");
  return channel["is_private"] === true && channel["is_member"] === true && result.privateChannels;
}
function channelChoice(item: unknown, result: SlackPickerChoices): Channel[] {
  if (!isRecord(item) || !allowedChannel(item, result)) return [];
  const id = item["id"];
  const name = item["name"];
  if (typeof id !== "string" || !/^[A-Z0-9]+$/.test(id)) return [];
  if (typeof name !== "string" || name.length === 0 || name.length > 200) return [];
  return [{ id, name }];
}
function channelsFrom(
  body: Record<string, unknown>,
  result: SlackPickerChoices,
): Channel[] | undefined {
  const channels = body["channels"];
  return Array.isArray(channels)
    ? channels.flatMap((item: unknown) => channelChoice(item, result))
    : undefined;
}
/** The next page cursor, "" at the end of the list (absent, null or empty), or undefined when malformed. */
function nextCursor(body: Record<string, unknown>): string | undefined {
  const metadata = body["response_metadata"];
  if (metadata === undefined) return "";
  if (!isRecord(metadata)) return undefined;
  const cursor = metadata["next_cursor"];
  if (cursor === undefined || cursor === null) return "";
  return typeof cursor === "string" ? cursor : undefined;
}
function initialChoices(connection: SlackConnectionRecord): SlackPickerChoices {
  return {
    workspace: { id: connection.teamId, name: connection.teamName },
    channels: [],
    availability: "available",
    publicChannels: connection.scopes.includes("channels:read"),
    privateChannels: connection.scopes.includes("groups:read"),
    partial: false,
  };
}
function recordFailure(
  result: SlackPickerChoices,
  status: "rate_limited" | "unauthorized" | "unavailable" | "missing_scope",
  transient = false,
): void {
  result.availability = status;
  result.partial = result.channels.length > 0 && (status === "rate_limited" || transient);
  if (!result.partial) result.channels = [];
}
function collectPage(body: Record<string, unknown>, result: SlackPickerChoices): string {
  const channels = channelsFrom(body, result);
  if (channels === undefined) {
    recordFailure(result, "unavailable");
    return "";
  }
  const remaining = 1000 - result.channels.length;
  result.channels.push(...channels.slice(0, remaining));
  if (channels.length > remaining) {
    result.partial = true;
    return "";
  }
  const cursor = nextCursor(body);
  if (cursor === undefined) result.partial = true;
  return cursor ?? "";
}
function reachedLimit(
  cursor: string,
  seen: Set<string>,
  page: number,
  result: SlackPickerChoices,
): boolean {
  return seen.has(cursor) || page === 4 || result.channels.length >= 1000;
}
async function loadPages(options: PickerApiOptions, result: SlackPickerChoices): Promise<void> {
  const types = [
    result.publicChannels && "public_channel",
    result.privateChannels && "private_channel",
  ]
    .filter(Boolean)
    .join(",");
  if (!types) {
    result.availability = "missing_scope";
    return;
  }
  let cursor = "";
  const seen = new Set<string>();
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ types, limit: "200", exclude_archived: "true" });
    if (cursor) params.set("cursor", cursor);
    const response = await pickerRequest(options, "conversations.list", params);
    if (response.status !== "ok") {
      recordFailure(result, response.status, response.transient === true);
      return;
    }
    cursor = collectPage(response.body, result);
    if (!cursor) return;
    if (reachedLimit(cursor, seen, page, result)) {
      result.partial = true;
      return;
    }
    seen.add(cursor);
  }
  return;
}
export class SlackPickerService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<SlackPickerChoices>>();
  private readonly cooldown: SlackPickerCooldown;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  constructor(options: ServiceOptions = {}) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.cooldown = new SlackPickerCooldown(this.now);
  }
  async choices(connection: SlackConnectionRecord): Promise<SlackPickerChoices> {
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          connection.organizationId,
          connection.id,
          connection.teamId,
          connection.providerApplicationId,
          connection.botUserId,
          connection.botAccessToken,
          connection.scopes,
          connection.teamName,
        ]),
      )
      .digest("hex");
    const pending = this.pending.get(key);
    if (pending) return pending;
    if (this.pending.size >= MAX_IN_FLIGHT)
      return { ...initialChoices(connection), availability: "unavailable" };
    const promise = this.load(connection, key).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }
  private async load(connection: SlackConnectionRecord, key: string): Promise<SlackPickerChoices> {
    const result = initialChoices(connection);
    const options = {
      connection,
      fetch: this.fetch,
      now: this.now,
      signal: AbortSignal.timeout(10_000),
      cooldown: this.cooldown,
    };
    await loadPages(options, result);
    if (
      result.availability === "available" ||
      (result.availability === "missing_scope" && !result.publicChannels && !result.privateChannels)
    ) {
      await this.loadTeam(options, key, result);
    }
    return result;
  }
  private async loadTeam(
    options: PickerApiOptions,
    key: string,
    result: SlackPickerChoices,
  ): Promise<void> {
    const cached = this.cache.get(key);
    if (cached && cached.expires > this.now()) {
      result.workspace.name = cached.value;
      return;
    }
    this.cache.delete(key);
    const team = await pickerTeamName(options);
    if (team.unauthorized) {
      recordFailure(result, "unauthorized");
      return;
    }
    if (team.name) {
      result.workspace.name = team.name;
      this.remember(this.cache, key, { value: team.name, expires: this.now() + TTL });
    }
  }
  private remember<T>(map: Map<string, T>, key: string, value: T): void {
    if (map.size >= MAX_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }
}
