import { createHash } from "node:crypto";
import type { SlackConnectionRecord } from "../../db/types.js";
import { isRecord, pickerRequest, pickerTeamName, type PickerApiOptions } from "./picker-api.js";
import type { SlackPickerChoices } from "./picker-types.js";

const TTL = 300_000;
const MAX_ENTRIES = 100;
const MAX_IN_FLIGHT = 32;
interface CacheEntry {
  expires: number;
  value: SlackPickerChoices;
}
interface ServiceOptions {
  fetch?: typeof fetch;
  now?: () => number;
}

type Channel = SlackPickerChoices["channels"][number];
function allowedChannel(channel: Record<string, unknown>, result: SlackPickerChoices): boolean {
  if (channel["is_im"] === true || channel["is_mpim"] === true || channel["is_archived"] === true)
    return false;
  if (channel["is_private"] === true) return result.privateChannels;
  if (channel["is_private"] === false) return result.publicChannels;
  return false;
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
function nextCursor(body: Record<string, unknown>): string {
  const metadata = body["response_metadata"];
  if (!isRecord(metadata)) return "";
  const cursor = metadata["next_cursor"];
  return typeof cursor === "string" ? cursor : "";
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
): void {
  result.availability = status;
  result.partial =
    result.channels.length > 0 && status !== "unauthorized" && status !== "missing_scope";
  if (!result.partial) result.channels = [];
}
function collectPage(body: Record<string, unknown>, result: SlackPickerChoices): string {
  const channels = channelsFrom(body, result);
  if (channels === undefined) {
    result.availability = "unavailable";
    result.partial = result.channels.length > 0;
    return "";
  }
  const remaining = 1000 - result.channels.length;
  result.channels.push(...channels.slice(0, remaining));
  if (channels.length <= remaining) return nextCursor(body);
  result.partial = true;
  return "";
}
function reachedLimit(
  cursor: string,
  seen: Set<string>,
  page: number,
  result: SlackPickerChoices,
): boolean {
  return seen.has(cursor) || page === 4 || result.channels.length >= 1000;
}
async function loadPages(
  options: PickerApiOptions,
  result: SlackPickerChoices,
): Promise<number | undefined> {
  const types = [
    result.publicChannels && "public_channel",
    result.privateChannels && "private_channel",
  ]
    .filter(Boolean)
    .join(",");
  if (!types) {
    result.availability = "missing_scope";
    return undefined;
  }
  let cursor = "";
  const seen = new Set<string>();
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ types, limit: "200", exclude_archived: "true" });
    if (cursor) params.set("cursor", cursor);
    const response = await pickerRequest(options, "conversations.list", params);
    if (response.status !== "ok") {
      recordFailure(result, response.status);
      return response.retryAfter;
    }
    cursor = collectPage(response.body, result);
    if (!cursor) return undefined;
    if (reachedLimit(cursor, seen, page, result)) {
      result.partial = true;
      return undefined;
    }
    seen.add(cursor);
  }
  return undefined;
}
export class SlackPickerService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<SlackPickerChoices>>();
  private readonly cooldown = new Map<string, number>();
  private readonly teamCooldown = new Map<string, number>();
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  constructor(options: ServiceOptions = {}) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }
  async choices(connection: SlackConnectionRecord): Promise<SlackPickerChoices> {
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          connection.organizationId,
          connection.id,
          connection.teamId,
          connection.botAccessToken,
          connection.scopes,
          connection.teamName,
        ]),
      )
      .digest("hex");
    const cached = this.cache.get(key);
    if (cached && cached.expires > this.now()) return cached.value;
    this.cache.delete(key);
    if ((this.cooldown.get(key) ?? 0) > this.now())
      return { ...initialChoices(connection), availability: "rate_limited" };
    this.cooldown.delete(key);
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
    };
    const retryAfter = await loadPages(options, result);
    if (retryAfter !== undefined) this.remember(this.cooldown, key, this.now() + retryAfter);
    if (result.availability === "available" || result.availability === "missing_scope") {
      const team =
        (this.teamCooldown.get(key) ?? 0) > this.now() ? {} : await pickerTeamName(options);
      if (team.retryAfter !== undefined)
        this.remember(this.teamCooldown, key, this.now() + team.retryAfter);
      if (team.unauthorized) recordFailure(result, "unauthorized");
      else {
        if (team.name) result.workspace.name = team.name;
        if (result.availability === "available")
          this.remember(this.cache, key, { value: result, expires: this.now() + TTL });
      }
    }
    return result;
  }
  private remember<T>(map: Map<string, T>, key: string, value: T): void {
    if (map.size >= MAX_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }
}
