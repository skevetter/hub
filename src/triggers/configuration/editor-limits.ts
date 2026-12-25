import type { Document } from "yaml";
import {
  LIMIT_BOUNDS,
  LIMIT_KEYS,
  type AuthoredLimits,
  type LimitKey,
} from "../../config/limits.js";
import { deleteIfPresent, sameValue, setIfChanged, setOptional } from "./editor-yaml.js";

/** Each limit as its field's text. Blank leaves it out. */
export type LimitsFormValue = Record<LimitKey, string>;

export const NO_LIMITS: LimitsFormValue = {
  daily_cost_usd: "",
  daily_runs: "",
  run_cost_usd: "",
  consecutive_failures: "",
};

export function readLimits(
  limits: AuthoredLimits | undefined,
): { limits: LimitsFormValue } | undefined {
  if (limits === undefined) return undefined;
  const value = { ...NO_LIMITS };
  for (const key of LIMIT_KEYS) value[key] = limits[key] === undefined ? "" : String(limits[key]);
  return { limits: value };
}

/** The document's key for the form's value; no key at all without a limit. */
export function writtenLimits(
  value: LimitsFormValue | undefined,
): { limits: AuthoredLimits } | undefined {
  if (value === undefined) return undefined;
  const limits: AuthoredLimits = {};
  for (const key of LIMIT_KEYS) {
    if (value[key].trim() !== "") limits[key] = Number(value[key]);
  }
  return Object.keys(limits).length === 0 ? undefined : { limits };
}

/** What is wrong with one limit's text, when anything is. */
export function limitError(value: LimitsFormValue | undefined, key: LimitKey): string | undefined {
  const text = value?.[key].trim() ?? "";
  if (text === "") return undefined;
  const { min, max, whole } = LIMIT_BOUNDS[key];
  const number = Number(text);
  if (number >= min && number <= max && (!whole || Number.isInteger(number))) return undefined;
  return whole
    ? `Use a whole number from ${String(min)} to ${String(max)}.`
    : `Use an amount from ${min.toFixed(2)} to ${String(max)}.`;
}

export function limitsErrors(value: LimitsFormValue | undefined): { limits?: string } {
  for (const key of LIMIT_KEYS) {
    const error = limitError(value, key);
    if (error !== undefined) return { limits: error };
  }
  return {};
}

/** Writes only the keys that changed, so comments stay where they were. */
export function patchLimits(
  document: Document,
  previous: LimitsFormValue | undefined,
  next: LimitsFormValue | undefined,
): void {
  if (sameValue(previous, next)) return;
  const written = writtenLimits(next)?.limits;
  if (written === undefined) {
    deleteIfPresent(document, ["limits"]);
    return;
  }
  if (!document.has("limits")) {
    setIfChanged(document, ["limits"], written);
    return;
  }
  for (const key of LIMIT_KEYS) {
    if (previous?.[key] !== next?.[key]) setOptional(document, ["limits", key], written[key]);
  }
}
