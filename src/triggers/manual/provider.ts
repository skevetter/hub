import { storedConfiguration } from "../stored-configuration.js";
import { z } from "zod";
import type { ProjectConfigurationStore } from "../../configuration/store.js";
import { isScriptStep, type CompiledTrigger } from "../../config/compiler.js";
import type { ExternalTrigger, TriggerProvider, TriggerProviderMatch } from "../index.js";
import {
  formatInvocationRejection,
  matchesInputFilters,
  inputFilterMiss,
  parseInvocation,
  parseStructuredInvocation,
  type InvocationInputDefinitions,
  type InvocationParseResult,
  type InvocationRejection,
} from "../invocation.js";

export const ManualRunPayloadSchema = z.object({
  expectedVersionId: z.uuid().optional(),
  trigger: z.string().min(1),
  actor: z.string().min(1),
  input: z.unknown(),
  data: z.record(z.string(), z.unknown()).optional(),
  source: z.enum(["manual.run", "webhook.received"]).optional(),
  publicDeliveryKey: z.string().min(1).optional(),
  authenticatedBy: z
    .object({
      kind: z.enum(["api-key", "cli-credential", "browser-session"]),
      credentialId: z.string().min(1),
      boundActor: z.string().nullable().optional(),
      /** Set by the dashboard alone, for a signed-in owner or admin with a verified email. */
      scriptOperator: z.boolean().optional(),
    })
    .optional(),
});

export type ManualRunPayload = z.infer<typeof ManualRunPayloadSchema>;
export type ManualRunIdentity = Pick<ManualRunPayload, "actor" | "authenticatedBy">;

const MAX_MANUAL_CONTEXT_BYTES = 64 * 1024;

interface TruncatedManualValue {
  truncated: true;
  bytes: number;
}
interface ManualMergeData {
  manual: {
    actor: string;
    input: string | TruncatedManualValue;
    data?: Readonly<Record<string, unknown>> | TruncatedManualValue | undefined;
    source: "manual.run" | "webhook.received";
    trigger: string;
    delivery_id: string;
    expected_version_id?: string;
  };
}
export interface ManualRunContext {
  provider: "manual";
  deliveryId: string;
  event: ManualMergeData;
}
export interface ManualRunOutputContext {
  provider: "manual";
  actor: string;
}

export type ManualRunRejectionCode =
  | "configuration_not_found"
  | "expected_configuration_not_current"
  | "trigger_not_found"
  | "actor_forbidden"
  | "key_actor_required";

export class ManualRunRejected extends Error {
  constructor(readonly code: ManualRunRejectionCode) {
    super(`manual run rejected: ${code}`);
    this.name = "ManualRunRejected";
  }
}

type ManualRunUnavailableReason =
  | "trigger_not_found"
  | "actor_forbidden"
  | "key_actor_required"
  | "invalid_input"
  | "trigger_filters_rejected";

export type ManualRunEligibility =
  | { eligible: true }
  | { eligible: false; reason: ManualRunUnavailableReason };

function unavailableReason(code: ManualRunRejectionCode): ManualRunUnavailableReason | undefined {
  return code === "trigger_not_found" || code === "actor_forbidden" || code === "key_actor_required"
    ? code
    : undefined;
}

export function findManualTrigger(
  triggers: readonly CompiledTrigger[],
  name: string,
): CompiledTrigger | undefined {
  return triggers.find((candidate) => candidate.name === name && candidate.on === "manual.run");
}

/** The compiled name match and the caller check that every manual dispatch applies, in order. */
export function resolveManualTrigger(
  triggers: readonly CompiledTrigger[],
  name: string,
  identity: ManualRunIdentity,
): CompiledTrigger {
  const trigger = findManualTrigger(triggers, name);
  if (trigger === undefined) throw new ManualRunRejected("trigger_not_found");
  authorizeManualIdentity(trigger, identity);
  return trigger;
}

/** Whether a manual dispatch of this trigger, with no input, would be accepted for this caller. */
export function manualRunEligibility(
  triggers: readonly CompiledTrigger[],
  request: { trigger: string; identity: ManualRunIdentity },
): ManualRunEligibility {
  const { trigger: name, identity } = request;
  try {
    const trigger = resolveManualTrigger(triggers, name, identity);
    const empty = { trigger: name, actor: identity.actor, input: "" };
    const invocation = parseManualInvocation(empty, trigger.inputs);
    if (invocation.status === "rejected") return { eligible: false, reason: "invalid_input" };
    return manualInvocationPassesFilters(trigger, invocation)
      ? { eligible: true }
      : { eligible: false, reason: "trigger_filters_rejected" };
  } catch (error) {
    const reason = error instanceof ManualRunRejected ? unavailableReason(error.code) : undefined;
    if (reason === undefined) throw error;
    return { eligible: false, reason };
  }
}

export function parseManualInvocation(
  payload: ManualRunPayload,
  definitions: InvocationInputDefinitions,
): InvocationParseResult {
  const data = isObjectInput(payload.input) ? payload.input : payload.data;
  let prompt = typeof payload.input === "string" ? payload.input : "";
  if (isObjectInput(payload.input) && Object.hasOwn(payload.input, "message")) {
    if (typeof payload.input["message"] !== "string") {
      const rejection: InvocationRejection = {
        code: "invalid_type",
        inputName: "message",
        expectedType: "string",
      };
      return {
        status: "rejected",
        prompt,
        inputs: Object.freeze({}),
        reason: formatInvocationRejection(rejection),
        rejection,
      };
    }
    prompt = payload.input["message"];
  }
  return data === undefined
    ? parseInvocation(prompt, definitions)
    : parseStructuredInvocation(prompt, data, definitions);
}

function isObjectInput(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function contextBytes(context: ManualRunContext): number {
  return Math.max(
    Buffer.byteLength(JSON.stringify(context)),
    Buffer.byteLength(JSON.stringify(context.event, null, 2)),
  );
}

function boundManualContext(context: ManualRunContext): void {
  if (contextBytes(context) <= MAX_MANUAL_CONTEXT_BYTES) return;
  const manual = context.event.manual;
  if (manual.data !== undefined) {
    manual.data = {
      truncated: true,
      bytes: Buffer.byteLength(JSON.stringify(manual.data)),
    };
  }
  if (contextBytes(context) <= MAX_MANUAL_CONTEXT_BYTES) return;
  manual.input = {
    truncated: true,
    bytes: Buffer.byteLength(JSON.stringify(manual.input)),
  };
  if (contextBytes(context) > MAX_MANUAL_CONTEXT_BYTES) {
    throw new Error("manual context metadata exceeds the context size limit");
  }
}

export function createManualRunProvider(
  configurationStoreForProject: (projectId: string) => ProjectConfigurationStore,
): TriggerProvider<"manual", ManualRunContext, ManualRunOutputContext> {
  return {
    name: "manual",
    eventNames: ["manual.run", "webhook.received"],
    async match(external) {
      const payload = ManualRunPayloadSchema.parse(external.payload);
      const stored = await storedConfiguration(external, configurationStoreForProject);
      if (!stored) throw new ManualRunRejected("configuration_not_found");
      if (
        payload.expectedVersionId !== undefined &&
        stored.revision.id !== payload.expectedVersionId
      ) {
        throw new ManualRunRejected("expected_configuration_not_current");
      }
      const trigger = findManualTrigger(stored.configuration.triggers, payload.trigger);
      if (!trigger) throw new ManualRunRejected("trigger_not_found");
      authorizeManualTrigger(trigger, payload, external.manualRetryAuthorization);
      const invocation = parseManualInvocation(payload, trigger.inputs);
      const triggerContext = createManualRunContext(
        payload,
        external.source,
        external.deliveryId,
        invocation.prompt,
      );
      const outputContext: ManualRunOutputContext = { provider: "manual", actor: payload.actor };
      if (invocation.status === "rejected") {
        return [
          {
            triggerName: trigger.name,
            triggerContext,
            outputContext,
            configurationRevisionId: stored.revision.id,
            hubConfig: stored.configuration,
            invocation,
          },
        ];
      }
      if (turnedAwayByInputs(external, trigger, invocation)) return "trigger_filters_rejected";
      const match: TriggerProviderMatch<ManualRunContext, ManualRunOutputContext> = {
        conversation: null,
        triggerName: trigger.name,
        triggerContext,
        outputContext,
        configurationRevisionId: stored.revision.id,
        hubConfig: stored.configuration,
        invocation,
      };
      return [match];
    },
    async materializeContext({ triggerContext }) {
      return triggerContext.event;
    },
  };
}

function turnedAwayByInputs(
  external: Pick<ExternalTrigger, "unfiltered" | "onFiltered">,
  trigger: CompiledTrigger,
  invocation: InvocationParseResult,
): boolean {
  if (external.unfiltered === true) return false;
  const miss = inputFilterMiss(invocation.inputs, trigger.filters?.inputs);
  if (miss !== undefined) external.onFiltered?.(miss);
  return miss !== undefined;
}

export function manualInvocationPassesFilters(
  trigger: CompiledTrigger,
  invocation: InvocationParseResult,
) {
  return (
    invocation.status === "rejected" ||
    matchesInputFilters(invocation.inputs, trigger.filters?.inputs)
  );
}

function authorizeManualTrigger(
  trigger: CompiledTrigger,
  payload: ManualRunPayload,
  retry: ManualRunIdentity | null | undefined,
): void {
  if (retry === null) throw new ManualRunRejected("key_actor_required");
  authorizeManualIdentity(trigger, retry ?? payload);
  if (retry === undefined) return;
  requireManualActorIdentity(payload);
  requireAllowedManualActor(trigger, payload.actor);
}

export function authorizeManualIdentity(
  trigger: CompiledTrigger,
  identity: ManualRunIdentity,
): void {
  if (trigger.steps.some(isScriptStep) && !mayStartScript(trigger, identity)) {
    throw new ManualRunRejected("key_actor_required");
  }
  requireManualActorIdentity(identity);
  requireAllowedManualActor(trigger, identity.actor);
}

/**
 * A script runs on the daemon host, so two callers may start one: an API key bound to the actor,
 * and a verified owner or admin whom the trigger names. A wildcard names nobody.
 */
function mayStartScript(trigger: CompiledTrigger, identity: ManualRunIdentity): boolean {
  const { actor, authenticatedBy } = identity;
  if (authenticatedBy?.kind === "api-key") return authenticatedBy.boundActor === actor;
  return (
    authenticatedBy?.kind === "browser-session" &&
    authenticatedBy.scriptOperator === true &&
    trigger.filters?.from_users?.includes(actor) === true
  );
}

function requireAllowedManualActor(trigger: CompiledTrigger, actor: string): void {
  const users = trigger.filters?.from_users;
  if (!users?.includes("*") && !users?.includes(actor)) {
    throw new ManualRunRejected("actor_forbidden");
  }
}

export function isReservedManualActor(actor: string): boolean {
  return actor.includes("@");
}

export function isAccountManualIdentity(identity: ManualRunIdentity): boolean {
  const kind = identity.authenticatedBy?.kind;
  return kind === "browser-session" || kind === "cli-credential";
}

function requireManualActorIdentity(identity: ManualRunIdentity): void {
  if (!isReservedManualActor(identity.actor)) return;
  const credential = identity.authenticatedBy;
  if (credential?.kind === "browser-session") return;
  // Older CLI receipts could carry a caller-supplied actor without a binding.
  if (credential?.kind === "cli-credential" && credential.boundActor === identity.actor) return;
  throw new ManualRunRejected("actor_forbidden");
}

function createManualRunContext(
  payload: ManualRunPayload,
  source: string,
  deliveryId: string,
  prompt: string,
): ManualRunContext {
  const data = isObjectInput(payload.input) ? payload.input : payload.data;
  const context: ManualRunContext = {
    provider: "manual",
    deliveryId: payload.publicDeliveryKey ?? deliveryId,
    event: {
      manual: {
        actor: payload.actor,
        input: prompt,
        ...(data === undefined ? {} : { data }),
        source: payload.source ?? (source === "webhook.received" ? source : "manual.run"),
        trigger: payload.trigger,
        delivery_id: payload.publicDeliveryKey ?? deliveryId,
        ...(payload.expectedVersionId === undefined
          ? {}
          : { expected_version_id: payload.expectedVersionId }),
      },
    },
  };
  boundManualContext(context);
  return context;
}
