import type { AuthServer } from "../../auth/server.js";
import {
  CONNECTION_ATTEMPT_LIFETIME_MINUTES,
  CONNECTIONS_RETURN_ROUTE,
  callbackConnectionAccess,
  cancelledConnectionResult,
  connectionAccess,
  connectionActionFailure,
  connectionCallbackFailure,
  connectionResult,
  manageConnectionAccess,
  newConnectionState,
  requiredConnectionId,
  stateHash,
} from "../../connections/shared.js";
import { DatabaseUnavailableError } from "../../db/errors.js";
import type {
  BindLinearConnectionInput,
  Database,
  LinearConnectionRecord,
} from "../../db/types.js";
import { outputContextProvider, replyOutputTool } from "../../execution-capabilities/outputs.js";
import { logger } from "../../logger.js";
import { createLinearProgressProvider } from "../../run-progress/linear.js";
import { LinearRunReplyWriter } from "../../run-replies/linear.js";
import { readTimelineScrubValues } from "../../run-timeline/secrets.js";
import { createLinearTriggerProvider } from "../../triggers/linear/provider.js";
import { createLinearReplyExecutor } from "../../triggers/linear/reply.js";
import {
  createLinearWebhookSource,
  type LinearWebhookSourceOptions,
} from "../../triggers/linear/webhook.js";
import { createLinearAgentClient } from "./agent.js";
import type {
  ProviderConnectionRegistration,
  ProviderRegistration,
  ProviderRequestCredential,
} from "../registration.js";
import {
  createLinearAccessTokens,
  createLinearApiClient,
  createLinearConnectionClient,
  linearConnectionRequiresReauthorization,
  type LinearApiClient,
  type LinearConnectionClient,
  type LinearInstallation,
} from "./client.js";

export interface LinearRegistrationConfiguration {
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
}

type PilotClientAuthority = Required<
  Pick<Parameters<typeof createLinearAgentClient>[0], "binding" | "authorize" | "authorizeRefresh">
>;

interface LinearPilotProvider {
  oauthClientId: string;
  activityClient(authority: PilotClientAuthority): ReturnType<typeof createLinearAgentClient>;
}

export interface LinearPilotRegistration {
  offer(
    event: Parameters<NonNullable<LinearWebhookSourceOptions["offerVerifiedLinearPilotEvent"]>>[0],
    provider: LinearPilotProvider,
  ): boolean | Promise<boolean>;
  suppressComment?(
    event: Parameters<
      NonNullable<LinearWebhookSourceOptions["suppressVerifiedLinearPilotComment"]>
    >[0],
    provider: LinearPilotProvider,
  ): boolean | Promise<boolean>;
}

export interface CreateLinearRegistrationOptions {
  database: Database | null;
  auth: AuthServer | null;
  applicationBaseUrl: string;
  publicBaseUrl?: string;
  environment?: NodeJS.ProcessEnv;
  configuration?: LinearRegistrationConfiguration | null;
  connectionClient?: LinearConnectionClient;
  apiClient?: LinearApiClient;
  linearPilot?: LinearPilotRegistration;
  fetch?: typeof fetch;
  configurationVersion?: number;
  expectedConfigurationVersion?: number;
  activateConfiguration?: boolean;
  onVerifiedInstallation?: (input: {
    configuration: unknown;
    expectedConfigurationVersion: number | undefined;
    callbackOrigin: string;
    userId: string;
    installation: LinearInstallation;
    binding: BindLinearConnectionInput;
  }) => Promise<void>;
}

interface LinearConnectionOptions {
  database: Database;
  auth: AuthServer;
  applicationBaseUrl: string;
  callbackOrigin: string;
  configurationVersion: number;
  configuration: LinearRegistrationConfiguration;
  expectedConfigurationVersion: number | undefined;
  activateConfiguration: boolean;
  onVerifiedInstallation: CreateLinearRegistrationOptions["onVerifiedInstallation"];
}

export function createLinearRegistration(
  options: CreateLinearRegistrationOptions,
): ProviderRegistration {
  const configuration = options.configuration ?? null;
  const publicBaseUrl = options.publicBaseUrl;
  if (configuration === null || publicBaseUrl === undefined) {
    return emptyLinearRegistration(options);
  }
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  const connectionClient =
    options.connectionClient ??
    createLinearConnectionClient({
      clientId: configuration.clientId,
      clientSecret: configuration.clientSecret,
      publicBaseUrl,
      ...fetchOption,
    });
  const database = options.database;
  const connectionForLinearOrganization = (linearOrganizationId: string) =>
    database?.findLinearConnection(linearOrganizationId) ?? Promise.resolve(undefined);
  const api =
    database === null
      ? undefined
      : (options.apiClient ??
        createLinearApiClient({
          connectionForLinearOrganization,
          withLinearConnectionRefresh: database.withLinearConnectionRefresh.bind(database),
          connectionClient,
          ...fetchOption,
        }));
  const webhook = createRegistrationWebhook({
    options,
    configuration,
    database,
    api,
    publicBaseUrl,
    connectionClient,
    connectionForLinearOrganization,
  });
  if (database === null) {
    return {
      connection: linearConnectionStatus(true),
      triggerProviders: [],
      sources: [webhook],
      outputs: [],
      requests: [{ name: "linear.events", handle: (request) => webhook.handle(request) }],
    };
  }
  return configuredLinearRegistration({
    options,
    configuration,
    database,
    api,
    webhook,
    publicBaseUrl,
    connectionClient,
    connectionForLinearOrganization,
  });
}

interface RegisteredLinearOptions {
  options: CreateLinearRegistrationOptions;
  configuration: LinearRegistrationConfiguration;
  database: Database | null;
  api: LinearApiClient | undefined;
  publicBaseUrl: string;
  connectionClient: LinearConnectionClient;
  connectionForLinearOrganization: Database["findLinearConnection"];
}

function configuredLinearRegistration({
  options,
  configuration,
  database,
  api,
  webhook,
  publicBaseUrl,
  connectionClient,
  connectionForLinearOrganization,
}: Omit<RegisteredLinearOptions, "database"> & {
  database: Database;
  webhook: ReturnType<typeof createLinearWebhookSource>;
}): ProviderRegistration {
  const connection = configuredLinearConnection({
    options,
    configuration,
    database,
    publicBaseUrl,
    connectionClient,
  });
  return {
    configurationSnapshot: {
      version: options.configurationVersion ?? 0,
      callbackOrigin: publicBaseUrl,
    },
    connection,
    ...linearApiExtensions({
      options,
      configuration,
      database,
      api,
      connectionForLinearOrganization,
    }),
    requestCredential: linearRequestCredential({
      options,
      database,
      connectionClient,
      connectionForLinearOrganization,
    }),
    triggerProviders: [
      ({ configurationStoreForProject }) =>
        createLinearTriggerProvider({
          configurationStoreForProject,
          ...(api === undefined ? {} : { client: api }),
          connectionForLinearOrganization,
        }),
    ],
    sources: [webhook],
    outputs: linearOutputs(api),
    requests: [{ name: "linear.events", handle: (request) => webhook.handle(request) }],
  };
}

function configuredLinearConnection({
  options,
  configuration,
  database,
  publicBaseUrl,
  connectionClient,
}: Pick<
  RegisteredLinearOptions,
  "options" | "configuration" | "publicBaseUrl" | "connectionClient"
> & { database: Database }): ProviderConnectionRegistration {
  if (options.auth === null) return linearConnectionStatus(true);
  return createLinearConnection(
    {
      database,
      auth: options.auth,
      applicationBaseUrl: options.applicationBaseUrl,
      callbackOrigin: publicBaseUrl,
      configurationVersion: options.configurationVersion ?? 0,
      configuration,
      expectedConfigurationVersion: options.expectedConfigurationVersion,
      activateConfiguration: options.activateConfiguration ?? false,
      onVerifiedInstallation: options.onVerifiedInstallation,
    },
    connectionClient,
  );
}

/** The workspace's app token, for Linear's own API. */
function linearRequestCredential({
  options,
  database,
  connectionClient,
  connectionForLinearOrganization,
}: Pick<
  RegisteredLinearOptions,
  "options" | "connectionClient" | "connectionForLinearOrganization"
> & { database: Database }): ProviderRequestCredential {
  const accessToken = createLinearAccessTokens({
    connectionForLinearOrganization,
    withLinearConnectionRefresh: database.withLinearConnectionRefresh.bind(database),
    connectionClient,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  return {
    hosts: ["api.linear.app"],
    async issue(organizationId, slug) {
      const usage = await database.organizationConnectionUsage(organizationId);
      const connection = usage.linear.find(
        (candidate) => candidate.organizationId === organizationId && candidate.slug === slug,
      );
      if (connection === undefined) throw new Error(`linear connection is unavailable: ${slug}`);
      return { token: await accessToken(connection.linearOrganizationId) };
    },
  };
}

function linearOutputs(api: LinearApiClient | undefined): ProviderRegistration["outputs"] {
  if (api === undefined) return [];
  return [
    {
      type: "linear.reply",
      tool: replyOutputTool,
      available: outputContextProvider("linear"),
      execute: createLinearReplyExecutor({ client: api }),
    },
  ];
}

function linearApiExtensions({
  options,
  configuration,
  database,
  api,
  connectionForLinearOrganization,
}: Pick<
  RegisteredLinearOptions,
  "options" | "configuration" | "api" | "connectionForLinearOrganization"
> & {
  database: Database;
}): Pick<ProviderRegistration, "linearRunReplyWriter" | "progressProvider"> {
  if (api === undefined) return {};
  return {
    linearRunReplyWriter: new LinearRunReplyWriter({
      client: api,
      database,
      connectionForLinearOrganization,
      clientSecret: configuration.clientSecret,
      providerApplicationId: configuration.clientId,
      secrets: readTimelineScrubValues(options.environment ?? process.env, [configuration]),
    }),
    progressProvider: createLinearProgressProvider({
      client: api,
      connectionForLinearOrganization,
      async readRunOutputContext(scope) {
        const run = await database.findTriggerRunForOrganization(scope.organizationId, scope.id);
        if (run?.outcome === "accepted" && run.projectId === scope.projectId)
          return run.outputContext;
        return undefined;
      },
      clientSecret: configuration.clientSecret,
    }),
  };
}

function createRegistrationWebhook({
  options,
  configuration,
  database,
  api,
  publicBaseUrl,
  connectionClient,
  connectionForLinearOrganization,
}: RegisteredLinearOptions) {
  const accept =
    database === null
      ? () => Promise.reject(new DatabaseUnavailableError())
      : (
          input: Omit<
            Parameters<Database["acceptLinearEvent"]>[0],
            "providerApplicationId" | "providerConfigurationVersion"
          >,
        ) =>
          database.acceptLinearEvent({
            ...input,
            providerApplicationId: configuration.clientId,
            providerConfigurationVersion: options.configurationVersion ?? 0,
          });
  return createLinearWebhookSource({
    signingSecret: configuration.webhookSecret,
    ...linearPilotWebhookOptions({
      options,
      clientId: configuration.clientId,
      publicBaseUrl,
      connectionClient,
      connectionForLinearOrganization,
    }),
    accept,
    ...(database === null
      ? {}
      : {
          findMarkedReceipt: database.findMarkedLinearReceipt.bind(database),
          findAppUserId: async (linearOrganizationId) => {
            const connection = await connectionForLinearOrganization(linearOrganizationId);
            return connection?.providerApplicationId === configuration.clientId
              ? connection.appUserId
              : undefined;
          },
          canHydrateIssue: async (linearOrganizationId) => {
            const connection = await database.findLinearConnection(linearOrganizationId);
            return connection !== undefined && !linearConnectionRequiresReauthorization(connection);
          },
        }),
    ...(api === undefined
      ? {}
      : {
          resolveIssue: ({ linearOrganizationId, issueId }) =>
            api.readIssue({ linearOrganizationId, issueId }),
        }),
  });
}

interface LinearPilotWebhookOptions {
  options: Pick<CreateLinearRegistrationOptions, "database" | "linearPilot" | "fetch">;
  clientId: string;
  publicBaseUrl: string;
  connectionClient: LinearConnectionClient;
  connectionForLinearOrganization: Database["findLinearConnection"];
}

function linearPilotWebhookOptions({
  options,
  clientId,
  publicBaseUrl,
  connectionClient,
  connectionForLinearOrganization,
}: LinearPilotWebhookOptions): Pick<
  LinearWebhookSourceOptions,
  "offerVerifiedLinearPilotEvent" | "suppressVerifiedLinearPilotComment"
> {
  const { database, linearPilot: pilot } = options;
  if (pilot === undefined || database === null) return {};
  const provider: LinearPilotProvider = {
    oauthClientId: clientId,
    activityClient: (authority) =>
      createLinearAgentClient({
        ...authority,
        pilotOperations: true,
        hubBaseUrl: publicBaseUrl,
        fetch: options.fetch ?? fetch,
        connectionForLinearOrganization,
        withLinearConnectionRefresh: database.withLinearConnectionRefresh.bind(database),
        connectionClient,
      }),
  };
  return {
    offerVerifiedLinearPilotEvent: (event) => pilot.offer(event, provider),
    ...(pilot.suppressComment === undefined
      ? {}
      : {
          suppressVerifiedLinearPilotComment: (event) =>
            pilot.suppressComment?.(event, provider) ?? false,
        }),
  };
}

function emptyLinearRegistration(
  options: Pick<CreateLinearRegistrationOptions, "database" | "auth" | "applicationBaseUrl">,
): ProviderRegistration {
  const connection =
    options.database === null || options.auth === null
      ? linearConnectionStatus(false)
      : createLinearConnection(
          {
            database: options.database,
            auth: options.auth,
            applicationBaseUrl: options.applicationBaseUrl,
            callbackOrigin: options.applicationBaseUrl,
            configurationVersion: 0,
            configuration: {
              clientId: "unconfigured",
              clientSecret: "unconfigured",
              webhookSecret: "unconfigured",
            },
            expectedConfigurationVersion: undefined,
            activateConfiguration: false,
            onVerifiedInstallation: undefined,
          },
          undefined,
        );
  return { connection, triggerProviders: [], sources: [], outputs: [], requests: [] };
}

function linearConnectionStatus(configured: boolean): ProviderConnectionRegistration {
  return {
    name: "linear",
    status: (connections) => linearStatus(configured, connections.linear),
    actions: {},
  };
}

function createLinearConnection(
  options: LinearConnectionOptions,
  client: LinearConnectionClient | undefined,
): ProviderConnectionRegistration {
  return {
    name: "linear",
    status: (connections) => linearStatus(client !== undefined, connections.linear),
    actions: {
      start: (request) => startAuthorization(options, client, request),
      disconnect: (request) => disconnectLinearConnection(options, client, request),
      callback: (request) => completeAuthorization(options, client, request),
    },
  };
}

async function startAuthorization(
  options: LinearConnectionOptions,
  client: LinearConnectionClient | undefined,
  request: Request,
): Promise<Response> {
  if (!isHttpsCallbackOrigin(options.callbackOrigin)) {
    return Response.json({ error: "https_required" }, { status: 400 });
  }
  const rejected = options.auth.rejectCookieMutation(request);
  if (rejected !== undefined) return rejected;
  try {
    const access = await manageConnectionAccess(options.auth, options.database, request);
    if (client === undefined)
      return Response.json({ error: "provider_not_configured" }, { status: 409 });
    const state = newConnectionState();
    await options.database.startConnectionAttempt({
      provider: "linear",
      stateVerifier: stateHash(state),
      access: connectionAccess(access),
      lifetimeMinutes: CONNECTION_ATTEMPT_LIFETIME_MINUTES,
      callbackOrigin: options.callbackOrigin,
      configurationVersion: options.configurationVersion,
      providerApplicationId: options.configuration.clientId,
      configurationSnapshot: { provider: "linear", ...options.configuration },
      expectedConfigurationVersion: options.expectedConfigurationVersion ?? null,
      activateConfiguration: options.activateConfiguration,
    });
    return Response.json({ url: client.authorizationUrl(state) });
  } catch (error) {
    return connectionActionFailure(error, "linear", "start");
  }
}

async function disconnectLinearConnection(
  options: LinearConnectionOptions,
  client: LinearConnectionClient | undefined,
  request: Request,
): Promise<Response> {
  const rejected = options.auth.rejectCookieMutation(request);
  if (rejected !== undefined) return rejected;
  try {
    const access = await manageConnectionAccess(options.auth, options.database, request);
    const disconnected = await options.database.disconnectConnection(
      "linear",
      requiredConnectionId(request),
      connectionAccess(access),
    );
    if (disconnected.provider === "linear" && disconnected.accessToken !== undefined) {
      void client?.revoke(disconnected.accessToken).catch((error: unknown) => {
        logger.warn({ err: error, provider: "linear" }, "provider cleanup failed after disconnect");
      });
    }
    return Response.json({ disconnected: true });
  } catch (error) {
    return connectionActionFailure(error, "linear", "disconnect");
  }
}

function isHttpsCallbackOrigin(value: string): boolean {
  try {
    const origin = new URL(value);
    return origin.protocol === "https:" && origin.username === "" && origin.password === "";
  } catch {
    return false;
  }
}

async function completeAuthorization(
  options: LinearConnectionOptions,
  client: LinearConnectionClient | undefined,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (state !== null && code === null && url.searchParams.get("error") === "access_denied") {
    return cancelledConnectionResult({
      auth: options.auth,
      database: options.database,
      request,
      provider: "linear",
      phase: "linear_authorization",
      state,
      applicationBaseUrl: options.applicationBaseUrl,
    });
  }
  if (state === null || code === null || client === undefined) {
    return connectionCallbackFailure({
      request,
      error: new LinearCallbackError(),
      provider: "linear",
      phase: "authorization",
      applicationBaseUrl: options.applicationBaseUrl,
      returnRoute: CONNECTIONS_RETURN_ROUTE,
    });
  }
  let returnRoute: string = CONNECTIONS_RETURN_ROUTE;
  let callbackOrigin = options.applicationBaseUrl;
  try {
    const access = await callbackConnectionAccess(options.auth, request);
    const attempt = await options.database.readConnectionAttempt({
      stateVerifier: stateHash(state),
      phase: "linear_authorization",
      access,
    });
    returnRoute = attempt.returnRoute;
    callbackOrigin = attempt.callbackOrigin;
    const installation = await client.exchangeCode(code);
    const binding = linearBinding(state, access, installation, options.configuration.clientId);
    await bindVerifiedLinearInstallation(options, attempt, installation, binding);
    return connectionResult(callbackOrigin, attempt.returnRoute, "linear_connected", "linear");
  } catch (error) {
    return connectionCallbackFailure({
      request,
      error,
      provider: "linear",
      phase: "authorization",
      applicationBaseUrl: callbackOrigin,
      returnRoute,
    });
  }
}

function bindVerifiedLinearInstallation(
  options: LinearConnectionOptions,
  attempt: Awaited<ReturnType<Database["readConnectionAttempt"]>>,
  installation: LinearInstallation,
  binding: BindLinearConnectionInput,
) {
  if (!attempt.activateConfiguration) return options.database.bindLinearConnection(binding);
  if (options.onVerifiedInstallation === undefined) {
    throw new Error("Linear installation handler unavailable");
  }
  return options.onVerifiedInstallation({
    configuration: attempt.configurationSnapshot,
    expectedConfigurationVersion: attempt.expectedConfigurationVersion ?? undefined,
    callbackOrigin: attempt.callbackOrigin,
    userId: attempt.userId,
    installation,
    binding,
  });
}

class LinearCallbackError extends Error {
  readonly code = "invalidInput";
  constructor() {
    super("invalid Linear callback");
  }
}

function linearBinding(
  state: string,
  access: Awaited<ReturnType<typeof callbackConnectionAccess>>,
  installation: LinearInstallation,
  providerApplicationId: string,
): BindLinearConnectionInput {
  return {
    stateVerifier: stateHash(state),
    phase: "linear_authorization",
    access,
    providerApplicationId,
    ...installation,
  };
}

function linearStatus(configured: boolean, bindings: readonly LinearConnectionRecord[]) {
  if (!configured) return { status: "notConfigured" as const };
  if (bindings.length === 0) return { status: "disconnected" as const };
  return bindings.some((binding) => linearConnectionRequiresReauthorization(binding))
    ? { status: "requiresReauthorization" as const }
    : { status: "connected" as const };
}
