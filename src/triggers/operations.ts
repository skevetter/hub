import type { Database } from "../db/types.js";
import { resumeTrigger } from "../limits/status.js";
import type { PublicOperationCapabilities } from "../public-operations/types.js";
import { runTriggerBulkAction } from "./bulk.js";
import { listTriggerRevisions } from "./history.js";
import type { OrganizationTriggerStore } from "./store.js";

/** What the public API may do with an organization's triggers. */
export function createOrganizationTriggerOperations(
  database: Database,
  store: OrganizationTriggerStore,
): ReturnType<NonNullable<PublicOperationCapabilities["triggerForOrganization"]>> {
  return {
    async resume(name, resumedBy) {
      const trigger = (await store.list()).find((candidate) => candidate.name === name);
      return trigger === undefined ? undefined : resumeTrigger(database, trigger, resumedBy);
    },
    async revisions(name, page) {
      const trigger = (await store.list()).find((candidate) => candidate.name === name);
      return trigger === undefined
        ? undefined
        : listTriggerRevisions(database, store, trigger, page);
    },
    bulk(input) {
      return runTriggerBulkAction(store, {
        action: input.action,
        targets: { names: input.names },
        userId: input.userId,
        sourceEvidence: credentialEvidence(input),
      });
    },
    async list() {
      return Promise.all(
        (await store.list()).map(async (trigger) => ({
          id: trigger.id,
          name: trigger.name,
          enabled: trigger.enabled,
          format: trigger.format,
          yaml: (await store.activeRevision(trigger)).yaml,
        })),
      );
    },
    async validate(yaml) {
      const prepared = await store.validate(yaml);
      return { name: prepared.compiled.authored.name };
    },
    async install(input) {
      const prepared = await store.validate(input.yaml);
      const existing = (await store.list()).find(
        ({ name }) => name === prepared.compiled.authored.name,
      );
      const trigger = await store.save({
        ...(existing === undefined ? {} : { triggerId: existing.id }),
        yaml: input.yaml,
        userId: null,
        sourceEvidence: credentialEvidence(input),
      });
      const revision = await store.activeRevision(trigger);
      return {
        triggerId: trigger.id,
        name: trigger.name,
        revisionId: revision.id,
        version: revision.version,
      };
    },
  };
}

/** What a revision saved by a credential records about where it came from. */
function credentialEvidence(input: {
  credentialKind: "apiKey" | "cliCredential";
  credentialId: string;
}) {
  return {
    kind: input.credentialKind === "apiKey" ? "api-key" : "cli-credential",
    credentialId: input.credentialId,
    authoredFormat: "self_contained_trigger_v1",
  };
}
