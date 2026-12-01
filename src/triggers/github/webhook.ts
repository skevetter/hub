import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  type NormalizedGitHubEvent,
  type WebhookPayload,
  WebhookPayloadSchema,
} from "../../auth/github-events.js";
import { isSpoolableDatabaseError } from "../../db/errors.js";
import type { ProviderEventAcceptance } from "../../db/types.js";
import { reportFailure } from "../../failures/index.js";
import { logger } from "../../logger.js";
import { readBoundedRequestBody } from "../../http/request-body.js";
import type { TriggerHandler, TriggerSource } from "../index.js";
import type { ProviderEventDropReasonCode } from "../drop-reason.js";
import { logProviderEventIntake } from "../audit.js";
import { ProviderSourceNotAcceptingError, WebhookReplayer } from "./webhook-replay.js";
import { MAX_WEBHOOK_BYTES, type SpoolDelivery, type WebhookSpool } from "./webhook-spool.js";

const MAX_HEADER_LENGTH = 128;

export interface WebhookSourceOptions {
  spool?: WebhookSpool;
  providerApplicationId?: string;
  replay?: boolean;
  assertReplayReady?: () => void;
  accept(input: {
    installationId: number;
    repositoryId?: number;
    deliveryId: string;
    signatureHash: string;
    source: string;
    repo?: string | null;
    payload: unknown;
    receivedAt: Date;
    dropReason?: ProviderEventDropReasonCode;
  }): Promise<ProviderEventAcceptance>;
  applyLifecycle(input: {
    installationId: number;
    event: "installation" | "installation_repositories";
    deliveryId: string;
    signatureHash: string;
    source: string;
    payload: unknown;
    receivedAt: Date;
  }): Promise<void>;
  synchronizePush?(input: {
    installationId: number;
    repositoryId: number;
    deliveryId: string;
    payload: unknown;
  }): Promise<void>;
}

export interface WebhookEndpoint extends TriggerSource {
  handle(request: Request): Promise<Response>;
}

interface VerifiedWebhook {
  body: WebhookPayload;
  delivery: Omit<SpoolDelivery, "providerApplicationId">;
}

/**
 * @param secret the App's webhook secret, or `undefined` when event triggers are not set up.
 * Without a secret there is nothing to check a signature against, so every delivery is refused
 * rather than trusted — an unconfigured endpoint must not become an unauthenticated one.
 */
export function createWebhookSource(
  secret: string | undefined,
  options: WebhookSourceOptions,
): WebhookEndpoint {
  const handlers = new Set<TriggerHandler>();
  const { spool, providerApplicationId } = options;
  const replayer = secret === undefined ? undefined : createReplayer(options, handlers);

  async function handle(request: Request): Promise<Response> {
    if (secret === undefined) {
      reportGitHubRejection("webhook_secret_unconfigured", 503);
      return new Response("Service Unavailable", { status: 503 });
    }
    const verified = await verifyWebhookRequest(request, secret);
    if (verified instanceof Response) return verified;

    try {
      return await handleVerifiedWebhook(verified, options, handlers);
    } catch (error) {
      if (isSpoolableDatabaseError(error)) {
        if (
          providerApplicationId !== undefined &&
          (await spool?.append({ ...verified.delivery, providerApplicationId }))
        ) {
          return new Response("OK", { status: 200 });
        }
        reportWebhookFailure(error, 503, request, secret);
        return Response.json({ error: "database_unavailable" }, { status: 503 });
      }
      reportWebhookFailure(error, 500, request, secret);
      return Response.json({ error: "webhook_processing_failed" }, { status: 500 });
    }
  }

  return {
    handle,
    async start(nextHandler: TriggerHandler): Promise<void> {
      handlers.add(nextHandler);
      void spool?.announce();
      replayer?.start();
    },
    async stop(): Promise<void> {
      const stopping = replayer?.stop();
      handlers.clear();
      await stopping;
    },
  };
}

function createReplayer(options: WebhookSourceOptions, handlers: Set<TriggerHandler>) {
  const { spool, providerApplicationId } = options;
  if (spool === undefined || providerApplicationId === undefined || options.replay !== true)
    return undefined;
  return new WebhookReplayer(spool, {
    providerApplicationId,
    assertReady() {
      if (handlers.size === 0) throw new ProviderSourceNotAcceptingError();
      options.assertReplayReady?.();
    },
    async intake(delivery) {
      const body = WebhookPayloadSchema.parse(JSON.parse(delivery.body));
      await handleVerifiedWebhook({ body, delivery }, options, handlers);
    },
  });
}

function reportWebhookFailure(
  error: unknown,
  status: number,
  request: Request,
  secret: string,
): void {
  const signature = request.headers.get("X-Hub-Signature-256");
  reportFailure(
    error,
    { operation: "github.webhook.handle", component: "triggers", provider: "github", status },
    { status, scrubValues: signature === null ? [secret] : [secret, signature] },
  );
}

async function handleVerifiedWebhook(
  verified: VerifiedWebhook,
  options: WebhookSourceOptions,
  handlers: Set<TriggerHandler>,
): Promise<Response> {
  const {
    body,
    delivery: { deliveryId, eventType, signatureHash, receivedAt },
  } = verified;
  const installationId = body.installation?.id;
  if (typeof installationId !== "number") {
    reportGitHubRejection("installation_id_missing", 400);
    return new Response("Bad Request", { status: 400 });
  }

  if (isLifecycleEvent(eventType)) {
    return handleLifecycle(options, verified, installationId, eventType);
  }

  const event = normalizeWebhookEvent({ body, deliveryId, eventType, receivedAt });
  let response: Promise<Response> | undefined;
  if (event === undefined) {
    logger.info({ deliveryId, eventType }, "skipping webhook event without repo or installation");
    const acceptance = await options.accept({
      installationId,
      deliveryId,
      signatureHash,
      source: `github.${eventType}`,
      payload: body,
      receivedAt: new Date(receivedAt),
      dropReason: "no_trigger_for_source",
    });
    logProviderEventIntake({
      provider: "github",
      source: `github.${eventType}`,
      deliveryId,
      acceptance,
    });
  } else {
    const acceptance = await options.accept(webhookAcceptanceInput(verified, event, handlers));
    logNormalizedIntake(verified, event, acceptance);
    if (!isExpiredRejection(acceptance)) {
      if (eventType === "push" && options.synchronizePush !== undefined) {
        await options.synchronizePush({
          installationId: event.installationId,
          repositoryId: event.repositoryId,
          deliveryId,
          payload: body,
        });
      }
      if (acceptance.status === "accepted") response = dispatchWebhook(handlers, acceptance.events);
    }
  }

  return response ?? new Response("OK", { status: 200 });
}

function isLifecycleEvent(
  eventType: string,
): eventType is "installation" | "installation_repositories" {
  return eventType === "installation" || eventType === "installation_repositories";
}

function webhookAcceptanceInput(
  verified: VerifiedWebhook,
  event: NormalizedGitHubEvent,
  handlers: Set<TriggerHandler>,
): Parameters<WebhookSourceOptions["accept"]>[0] {
  return {
    installationId: event.installationId,
    repositoryId: event.repositoryId,
    deliveryId: verified.delivery.deliveryId,
    signatureHash: verified.delivery.signatureHash,
    source: `github.${verified.delivery.eventType}`,
    repo: event.repo,
    payload: event,
    receivedAt: new Date(event.createdAt),
    ...(handlers.size === 0 ? { dropReason: "configuration_unavailable" } : {}),
  };
}

function logNormalizedIntake(
  verified: VerifiedWebhook,
  event: NormalizedGitHubEvent,
  acceptance: ProviderEventAcceptance,
): void {
  logProviderEventIntake({
    provider: "github",
    source: `github.${verified.delivery.eventType}`,
    deliveryId: verified.delivery.deliveryId,
    repository: event.repo,
    resourceId: String(event.repositoryId),
    acceptance,
  });
}

function isExpiredRejection(acceptance: ProviderEventAcceptance): boolean {
  return acceptance.status !== "accepted" && acceptance.payloadExpiryState !== undefined;
}

async function verifyWebhookRequest(
  request: Request,
  secret: string,
): Promise<VerifiedWebhook | Response> {
  const signature = request.headers.get("X-Hub-Signature-256") ?? undefined;

  if (signature === undefined) {
    reportGitHubRejection("signature_header_missing", 401, secret);
    return new Response("Unauthorized", { status: 401 });
  }

  const captured = await readBoundedRequestBody(request, MAX_WEBHOOK_BYTES);
  if (captured instanceof Response) return captured;
  return verifyCapturedWebhook(request, captured, secret, signature);
}

function verifyCapturedWebhook(
  request: Request,
  captured: Uint8Array,
  secret: string,
  signature: string,
): VerifiedWebhook | Response {
  if (!verifySignature(secret, captured, signature)) {
    reportGitHubRejection("signature_verification_failed", 401, secret, signature);
    return new Response("Unauthorized", { status: 401 });
  }

  const signatureHash = hashWebhookSignature(signature);
  const eventType = request.headers.get("X-GitHub-Event") ?? undefined;
  const deliveryId = request.headers.get("X-GitHub-Delivery") ?? undefined;

  if (!isWebhookHeader(eventType) || !isWebhookHeader(deliveryId)) {
    reportGitHubRejection("required_headers_missing", 400, secret, signature);
    return new Response("Bad Request", { status: 400 });
  }

  const parsed = parseWebhookBody(captured, secret, signature);
  if (parsed instanceof Response) return parsed;
  return {
    body: parsed.body,
    delivery: {
      body: parsed.raw,
      deliveryId,
      eventType,
      signatureHash,
      receivedAt: new Date().toISOString(),
    },
  };
}

function isWebhookHeader(value: string | undefined): value is string {
  return value !== undefined && value.length <= MAX_HEADER_LENGTH && value.length > 0;
}

function parseWebhookBody(
  captured: Uint8Array,
  secret: string,
  signature: string,
): { body: WebhookPayload; raw: string } | Response {
  let rawJson: unknown;
  let raw: string;

  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(captured);
    rawJson = JSON.parse(raw);
  } catch (error) {
    reportFailure(
      error,
      { operation: "github.webhook.parse", component: "triggers", provider: "github", status: 400 },
      { status: 400, scrubValues: [secret, signature] },
    );
    return Response.json({ error: "request body must be valid JSON" }, { status: 400 });
  }

  const parsedBody = WebhookPayloadSchema.safeParse(rawJson);

  if (!parsedBody.success) {
    reportGitHubRejection("invalid_payload", 400, secret, signature);
    // All nested fields catch parse failures, so the legacy issues shape is root-only.
    const issues = { _errors: parsedBody.error.issues.map((issue) => issue.message) };
    return Response.json({ error: "invalid webhook payload", issues }, { status: 400 });
  }

  return { body: parsedBody.data, raw };
}

/** A refused delivery is an unsigned one (401), an unconfigured endpoint (503), or malformed. */
function rejectionKind(status: number): "authentication" | "conflict" | "validation" {
  if (status === 401) return "authentication";
  if (status === 503) return "conflict";
  return "validation";
}

function reportGitHubRejection(
  reason: string,
  status: number,
  secret?: string,
  signature?: string,
): void {
  reportFailure(
    Object.assign(new Error("GitHub webhook request rejected"), { code: reason }),
    { operation: "github.webhook.verify", component: "triggers", provider: "github", status },
    {
      status,
      kind: rejectionKind(status),
      scrubValues: [
        ...(secret === undefined ? [] : [secret]),
        ...(signature === undefined ? [] : [signature]),
      ],
    },
  );
}

async function handleLifecycle(
  options: WebhookSourceOptions,
  webhook: VerifiedWebhook,
  installationId: number,
  eventType: "installation" | "installation_repositories",
): Promise<Response> {
  await options.applyLifecycle({
    installationId,
    event: eventType,
    deliveryId: webhook.delivery.deliveryId,
    signatureHash: webhook.delivery.signatureHash,
    source: `github.${webhook.delivery.eventType}`,
    payload: webhook.body,
    receivedAt: new Date(webhook.delivery.receivedAt),
  });
  logger.info(
    {
      provider: "github",
      source: `github.${webhook.delivery.eventType}`,
      deliveryId: webhook.delivery.deliveryId,
      installationId,
    },
    "provider lifecycle event accepted",
  );
  return new Response("OK", { status: 200 });
}

async function dispatchWebhook(
  handlers: Set<TriggerHandler>,
  triggers: readonly Parameters<TriggerHandler>[0][],
): Promise<Response> {
  await Promise.all(
    triggers.flatMap((trigger) => Array.from(handlers, (handler) => handler(trigger))),
  );

  return new Response("OK", { status: 200 });
}

export function verifySignature(
  secret: string,
  payload: string | Uint8Array,
  signature: string,
): boolean {
  const expected = "sha256=" + createHmac("sha256", secret).update(payload).digest("hex");

  if (expected.length !== signature.length) {
    return false;
  }

  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

export function hashWebhookSignature(signature: string): string {
  return createHash("sha256").update(signature).digest("hex");
}

export function normalizeWebhookEvent(options: {
  body: WebhookPayload;
  deliveryId: string;
  eventType: string;
  receivedAt?: string;
}): NormalizedGitHubEvent | undefined {
  const repo = options.body.repository?.full_name;
  const repositoryId = options.body.repository?.id;
  const installationId = options.body.installation?.id;

  if (typeof repo !== "string" || repo.length === 0) {
    return undefined;
  }

  if (typeof installationId !== "number") {
    return undefined;
  }

  if (typeof repositoryId !== "number") {
    return undefined;
  }

  return {
    id: options.deliveryId,
    type: options.eventType,
    repo,
    repositoryId,
    installationId,
    payload: options.body,
    createdAt: options.receivedAt ?? new Date().toISOString(),
  };
}
