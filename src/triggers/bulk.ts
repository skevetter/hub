import { parseDocument } from "yaml";

import { OrganizationTriggerNotFoundError } from "../db/errors.js";
import type { OrganizationTriggerRecord } from "../db/types.js";
import { reportFailure } from "../failures/index.js";
import type { TriggerBulkAction, TriggerBulkResult } from "./bulk-contract.js";
import { TriggerDocumentError } from "./configuration/index.js";
import type { OrganizationTriggerStore } from "./store.js";

export interface TriggerBulkInput {
  action: TriggerBulkAction;
  /** Triggers by id or by name. A repeated one is acted on once. */
  targets: { ids: readonly string[] } | { names: readonly string[] };
  userId: string | null;
  sourceEvidence?: unknown;
}

/**
 * Acts on each trigger in turn, so one that cannot change does not stop the rest, and answers for
 * every one asked about in the order asked.
 */
export async function runTriggerBulkAction(
  store: OrganizationTriggerStore,
  input: TriggerBulkInput,
): Promise<TriggerBulkResult[]> {
  const byIds = "ids" in input.targets;
  const asked = [...new Set("ids" in input.targets ? input.targets.ids : input.targets.names)];
  const known = new Map(
    (await store.list()).map((trigger) => [byIds ? trigger.id : trigger.name, trigger]),
  );
  const results: TriggerBulkResult[] = [];
  for (const key of asked) {
    const trigger = known.get(key);
    results.push(
      trigger === undefined
        ? { id: byIds ? key : null, name: key, status: "not_found", message: null }
        : await actOn(store, trigger, input),
    );
  }
  return results;
}

async function actOn(
  store: OrganizationTriggerStore,
  trigger: OrganizationTriggerRecord,
  input: TriggerBulkInput,
): Promise<TriggerBulkResult> {
  const answer = (status: TriggerBulkResult["status"], message: string | null = null) => ({
    id: trigger.id,
    name: trigger.name,
    status,
    message,
  });
  try {
    if (input.action === "delete") {
      await store.delete(trigger.id);
      return answer("done");
    }
    const enabled = input.action === "enable";
    if (trigger.enabled === enabled) return answer("unchanged");
    const { yaml } = await store.activeRevision(trigger);
    await store.save({
      triggerId: trigger.id,
      yaml: withEnabled(yaml, enabled),
      userId: input.userId,
      ...(input.sourceEvidence === undefined ? {} : { sourceEvidence: input.sourceEvidence }),
    });
    return answer("done");
  } catch (error) {
    if (error instanceof OrganizationTriggerNotFoundError) return answer("not_found");
    if (error instanceof TriggerDocumentError) {
      return answer(
        "failed",
        error.issues
          .map(({ path, message }) =>
            path.length === 0 ? message : `${path.join(".")} ${message}`,
          )
          .join(". "),
      );
    }
    reportFailure(error, { operation: `trigger.bulk.${input.action}`, component: "triggers" });
    return answer("failed", "Hub couldn't change this trigger.");
  }
}

/** The same document with only `enabled` set, so comments and layout survive. */
export function withEnabled(yaml: string, enabled: boolean): string {
  const document = parseDocument(yaml, { compat: ["timestamp"] });
  document.set("enabled", enabled);
  return document.toString({ lineWidth: 0 });
}
