import type { SlackConnectionRecord } from "../../db/types.js";
import type { SlackPickerChoices } from "./picker-types.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Availability = SlackPickerChoices["availability"];
type ApiResult =
  | { status: "ok"; body: Record<string, unknown> }
  | { status: Exclude<Availability, "available" | "missing_scope">; retryAfter?: number };
export interface PickerApiOptions {
  connection: SlackConnectionRecord;
  fetch: typeof fetch;
  signal: AbortSignal;
  now: () => number;
}

function retryDelay(response: Response, now: number): number {
  const value = response.headers.get("retry-after") ?? "";
  const seconds = Number(value);
  const delay =
    value.trim() !== "" && Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay)
    ? Math.max(1000, Math.min(delay, Number.MAX_SAFE_INTEGER - now))
    : 60_000;
}

export async function pickerRequest(
  options: PickerApiOptions,
  method: "conversations.list" | "team.info",
  params: URLSearchParams,
): Promise<ApiResult> {
  try {
    const response = await options.fetch(`https://slack.com/api/${method}?${params}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${options.connection.botAccessToken}` },
      redirect: "error",
      signal: options.signal,
    });
    if (response.status === 429)
      return { status: "rate_limited", retryAfter: retryDelay(response, options.now()) };
    if (response.status === 401 || response.status === 403) return { status: "unauthorized" };
    if (!response.ok) return { status: "unavailable" };
    const body: unknown = await response.json();
    if (!isRecord(body)) return { status: "unavailable" };
    const data = body;
    if (data["ok"] === true) return { status: "ok", body: data };
    if (
      ["invalid_auth", "not_authed", "token_revoked", "account_inactive", "missing_scope"].includes(
        String(data["error"]),
      )
    )
      return { status: "unauthorized" };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export async function pickerTeamName(
  options: PickerApiOptions,
): Promise<{ name?: string; failed?: boolean; retryAfter?: number }> {
  if (!options.connection.scopes.includes("team:read")) return {};
  const result = await pickerRequest(options, "team.info", new URLSearchParams());
  if (result.status !== "ok")
    return {
      failed: true,
      ...(result.retryAfter === undefined ? {} : { retryAfter: result.retryAfter }),
    };
  const team = result.body["team"];
  if (!isRecord(team)) return { failed: true };
  const candidate = team;
  if (
    candidate["id"] !== options.connection.teamId ||
    typeof candidate["name"] !== "string" ||
    !candidate["name"].trim() ||
    candidate["name"].length > 200
  )
    return { failed: true };
  return { name: candidate["name"] };
}
