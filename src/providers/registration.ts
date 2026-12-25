import type { RequestTarget, RequestToken } from "../workflows/request-credentials.js";
import type { IntegrationToolHandlers } from "../integration-tools/index.js";
import type { ProjectConfigurationStore } from "../configuration/store.js";
import type { ConnectionResolutionContext, ConnectionResolver } from "../config/connections.js";
import type { OrganizationConnectionUsage } from "../db/types.js";
import type { OutputExecutor, OutputToolDefinition } from "../execution-capabilities/outputs.js";
import type { TriggerProvider, TriggerSource } from "../triggers/index.js";
import type {
  AttachmentCapabilityRegistry,
  AttachmentProvider,
  AttachmentResolver,
} from "../attachments/capabilities.js";
import type { ProgressProvider } from "../run-progress/types.js";
import type { LinearRunReplyWriter } from "../run-replies/linear.js";
import type { SlackDeliveryStatus } from "../triggers/slack/source/index.js";

export interface TriggerProviderResources {
  configurationStoreForProject: (projectId: string) => ProjectConfigurationStore;
  connectionsForProject: (projectId: string) => ConnectionResolver;
  attachments?: AttachmentCapabilityRegistry;
}

export type TriggerProviderFactory = (
  resources: TriggerProviderResources,
) => TriggerProvider | undefined;

export interface ProviderIntegrationRegistration {
  resolve(
    projectId: string,
    connectionSlug: string,
    value: string,
    context?: ConnectionResolutionContext,
  ): Promise<string>;
  githubAuthority?: GitHubAuthorityRegistration;
}

export interface GitHubAuthorityRegistration {
  mint(input: {
    projectId: string;
    connectionSlug: string;
    repositories: readonly string[];
    permissions: Readonly<Record<string, "read" | "write" | "admin">>;
  }): Promise<{
    token: string;
    expiresAt: number;
    botUserId: number;
    botLogin: string;
  }>;
  revoke(token: string): Promise<void>;
}

/** Posts one Hub alert to a channel of one of the organization's connections. */
export interface ProviderAlertSender {
  send(input: {
    organizationId: string;
    connectionId: string;
    channelId: string;
    text: string;
  }): Promise<void>;
}

/** How a request step gets this provider's token, and the only hosts it may go to. */
export interface ProviderRequestCredential {
  hosts: readonly string[];
  issue(organizationId: string, slug: string, target: RequestTarget): Promise<RequestToken>;
}

export interface ProviderConnectionRegistration {
  name: string;
  status(connections: OrganizationConnectionUsage): unknown;
  actions: Readonly<Record<string, (request: Request) => Promise<Response>>>;
}

export interface ProviderOutputRegistration {
  type: string;
  tool: OutputToolDefinition;
  available?: (outputContext: unknown) => boolean;
  execute: OutputExecutor;
}

export interface ProviderRequestRegistration {
  name: string;
  handle(request: Request): Promise<Response>;
}

export interface ProviderAttachmentRegistration {
  provider: AttachmentProvider;
  resolve: AttachmentResolver;
}

export interface ProviderRegistration {
  configurationSnapshot?: { version: number; callbackOrigin: string };
  connection: ProviderConnectionRegistration;
  integration?: ProviderIntegrationRegistration | undefined;
  requestCredential?: ProviderRequestCredential | undefined;
  alertSender?: ProviderAlertSender | undefined;
  triggerProviders: readonly TriggerProviderFactory[];
  sources: readonly TriggerSource[];
  outputs: readonly ProviderOutputRegistration[];
  integrationTools?: IntegrationToolHandlers | undefined;
  requests: readonly ProviderRequestRegistration[];
  attachment?: ProviderAttachmentRegistration | undefined;
  progressProvider?: ProgressProvider | undefined;
  linearRunReplyWriter?: LinearRunReplyWriter | undefined;
  slackDelivery?: { status(): SlackDeliveryStatus; retry(): Promise<void> } | undefined;
}

/**
 * A registration that stands in for another one, so it has to say what it does with every capability.
 * Adding a capability to ProviderRegistration breaks the build until each stand-in forwards it.
 */
export type ForwardedProviderRegistration = {
  [K in keyof Omit<ProviderRegistration, "configurationSnapshot">]-?: ProviderRegistration[K];
};
