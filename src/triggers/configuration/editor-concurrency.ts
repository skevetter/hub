import type { Document } from "yaml";
import {
  MAX_CONCURRENCY_LIMIT,
  type AuthoredConcurrency,
  type ConcurrencyMode,
} from "../../config/concurrency.js";
import { deleteIfPresent, sameValue, setIfChanged, setOptional } from "./editor-yaml.js";

export interface ConcurrencyFormValue {
  limit: string;
  group: string;
  whenFull: ConcurrencyMode;
}

export function readConcurrency(
  concurrency: AuthoredConcurrency | undefined,
): { concurrency: ConcurrencyFormValue } | undefined {
  if (concurrency === undefined) return undefined;
  const { limit, group, when_full: whenFull } = concurrency;
  return {
    concurrency: { limit: String(limit), group: group ?? "", whenFull: whenFull ?? "queue" },
  };
}

/** The document's key for the form's value; no key at all without a limit. */
export function writtenConcurrency(
  value: ConcurrencyFormValue | undefined,
): { concurrency: AuthoredConcurrency } | undefined {
  if (value === undefined || value.limit.trim() === "") return undefined;
  const group = value.group.trim();
  return {
    concurrency: {
      limit: Number(value.limit),
      ...(group === "" ? {} : { group }),
      ...(value.whenFull === "queue" ? {} : { when_full: value.whenFull }),
    },
  };
}

export function concurrencyErrors(value: ConcurrencyFormValue | undefined): {
  concurrency?: string;
} {
  const limit = value?.limit.trim() ?? "";
  if (limit === "") return {};
  const count = Number(limit);
  return Number.isInteger(count) && count >= 1 && count <= MAX_CONCURRENCY_LIMIT
    ? {}
    : { concurrency: `Use a whole number from 1 to ${String(MAX_CONCURRENCY_LIMIT)}.` };
}

/** Writes only the keys that changed, so comments and an explicit `queue` stay as they were. */
export function patchConcurrency(
  document: Document,
  previous: ConcurrencyFormValue | undefined,
  next: ConcurrencyFormValue | undefined,
): void {
  if (sameValue(previous, next)) return;
  const written = writtenConcurrency(next)?.concurrency;
  if (written === undefined) {
    deleteIfPresent(document, ["concurrency"]);
    return;
  }
  if (!document.has("concurrency")) {
    setIfChanged(document, ["concurrency"], written);
    return;
  }
  setIfChanged(document, ["concurrency", "limit"], written.limit);
  setOptional(document, ["concurrency", "group"], written.group);
  if (previous?.whenFull !== next?.whenFull) {
    setOptional(document, ["concurrency", "when_full"], written.when_full);
  }
}
