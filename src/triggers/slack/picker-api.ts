import type { SlackPickerCooldown, SlackMethod } from "./picker-cooldown.js";
import type { SlackConnectionRecord } from "../../db/types.js";
import type { SlackPickerChoices } from "./picker-types.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Availability = SlackPickerChoices["availability"];
type ApiResult =
  | { status: "ok"; body: Record<string, unknown> }
  | { status: Exclude<Availability, "available">; retryAfter?: number; transient?: boolean };
export interface PickerApiOptions {
  connection: SlackConnectionRecord;
  fetch: typeof fetch;
  signal: AbortSignal;
  now: () => number;
  cooldown: SlackPickerCooldown;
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

function logicalFailure(error: unknown, response: Response, now: number): ApiResult {
  if (typeof error !== "string") return { status: "unavailable" };
  if (error === "missing_scope") return { status: "missing_scope" };
  if (error === "ratelimited" || error === "rate_limited")
    return { status: "rate_limited", retryAfter: retryDelay(response, now) };
  if (["internal_error", "fatal_error", "request_timeout", "service_unavailable"].includes(error))
    return { status: "unavailable", transient: true };
  if (
    [
      "invalid_auth",
      "not_authed",
      "token_revoked",
      "token_expired",
      "account_inactive",
      "team_access_not_granted",
      "access_denied",
      "ekm_access_denied",
      "no_permission",
      "not_allowed_token_type",
      "enterprise_is_restricted",
      "org_login_required",
    ].includes(error)
  )
    return { status: "unauthorized" };
  return { status: "unavailable" };
}

export async function pickerRequest(
  options: PickerApiOptions,
  method: SlackMethod,
  params: URLSearchParams,
): Promise<ApiResult> {
  const permit = options.cooldown.acquire(options.connection, method);
  if (!permit) return { status: "rate_limited" };
  try {
    const result = await performRequest(options, method, params);
    if (result.status === "rate_limited" && result.retryAfter !== undefined)
      permit.wait(result.retryAfter);
    return result;
  } finally {
    permit.release();
  }
}

const UNREADABLE = Symbol("unreadable");

/** A body that fails to read (a timeout or abort mid-body) is transient; a body that is not JSON is not. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    return error instanceof SyntaxError ? null : UNREADABLE;
  }
}

async function performRequest(
  options: PickerApiOptions,
  method: SlackMethod,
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
    if (!response.ok) return { status: "unavailable", transient: response.status >= 500 };
    const body = await readJson(response);
    if (body === UNREADABLE) return { status: "unavailable", transient: true };
    if (!isRecord(body)) return { status: "unavailable" };
    if (body["ok"] === true) return { status: "ok", body };
    if (body["ok"] !== false) return { status: "unavailable" };
    return logicalFailure(body["error"], response, options.now());
  } catch {
    return { status: "unavailable", transient: true };
  }
}

export async function pickerTeamName(
  options: PickerApiOptions,
): Promise<{ name?: string; unauthorized?: boolean }> {
  if (!options.connection.scopes.includes("team:read")) return {};
  const result = await pickerRequest(options, "team.info", new URLSearchParams());
  if (result.status !== "ok") return { unauthorized: result.status === "unauthorized" };
  const team = result.body["team"];
  if (!isRecord(team)) return {};
  const candidate = team;
  if (
    candidate["id"] !== options.connection.teamId ||
    typeof candidate["name"] !== "string" ||
    !candidate["name"].trim() ||
    candidate["name"].length > 200
  )
    return {};
  return { name: candidate["name"] };
}
