import { parseTriggerDocument } from "../triggers/configuration/index.js";
import {
  isAgentStep as isAuthoredAgentStep,
  type TriggerStep,
} from "../triggers/configuration/schema.js";
import { normalizeSteps, stepContinuation } from "../triggers/configuration/steps.js";
import { dump } from "js-yaml";
import { loadYaml } from "../config/yaml.js";
import { z } from "zod";
import {
  compiledConfigurationHash,
  isAgentStep,
  parseCompiledHubConfig,
  type CompiledAgent,
  type CompiledHubConfig,
  type CompiledStep,
  type CompiledTriggerFilter,
  type CompiledTrigger,
} from "../config/compiler.js";
import type { EnvironmentConfig } from "../config/schema.js";
import {
  compileHubBundle,
  HUB_RESOURCE_PATH,
  type CompiledHubBundle,
  type HubBundleAgentValidationTarget,
  type HubBundleFile,
} from "../config/bundle.js";
import type { PromptPartialBundleFile } from "../config/prompt-partials.js";
import type {
  ConnectionProvider,
  Database,
  ProjectConfigurationRevisionRecord,
  ProjectTriggerRoute,
} from "../db/types.js";
import {
  configurationValidationErrors,
  type ConfigurationValidationErrors,
} from "./validation-errors.js";

export interface StoredProjectConfiguration {
  revision: ProjectConfigurationRevisionRecord;
  configuration: CompiledProjectConfiguration;
}

export interface DaemonAgentConfigurationValidator {
  validateAgentConfiguration(
    daemonId: string,
    agent: CompiledAgent,
    options?: { cwd?: string },
  ): Promise<
    | { valid: true }
    | {
        valid: false;
        issues: readonly {
          path: readonly (string | number)[];
          message: string;
        }[];
      }
  >;
}

export type CompiledProjectConfiguration = Omit<CompiledHubConfig, "environments" | "triggers"> & {
  environments: readonly (
    | Exclude<EnvironmentConfig, { kind: "daemon" }>
    | (Extract<EnvironmentConfig, { kind: "daemon" }> & {
        daemonId: string;
        daemons?: readonly { name: string; daemonId: string }[] | undefined;
      })
  )[];
  triggers: readonly CompiledTrigger[];
};

const storedPromptPartialsSchema = z.object({
  partials: z.array(z.object({ path: z.string(), content: z.string() })),
});

const storedBundleSchema = z.object({
  bundle: z.object({
    authoredHash: z.string(),
    files: z.array(z.object({ path: z.string(), content: z.string() })),
  }),
});

export function revisionBundleFiles(
  revision: Pick<ProjectConfigurationRevisionRecord, "sourceEvidence">,
): readonly HubBundleFile[] {
  const parsed = storedBundleSchema.safeParse(revision.sourceEvidence);
  return parsed.success ? parsed.data.bundle.files : [];
}

function addBundleEvidence(sourceEvidence: unknown, bundle: CompiledHubBundle): unknown {
  const evidence = {
    authoredHash: bundle.authoredHash,
    files: bundle.files.map(({ path, content }) => ({ path, content })),
  };
  return typeof sourceEvidence === "object" && sourceEvidence !== null
    ? { ...sourceEvidence, bundle: evidence }
    : { sourceEvidence, bundle: evidence };
}

/**
 * The partial files a revision was built from, read back out of the evidence this
 * module writes. Revisions are immutable, so this is the authored source the
 * dashboard editor reopens — the compiled configuration inlines the same content.
 */
export function revisionPromptPartials(
  revision: Pick<ProjectConfigurationRevisionRecord, "sourceEvidence">,
): readonly PromptPartialBundleFile[] {
  const parsed = storedPromptPartialsSchema.safeParse(revision.sourceEvidence);
  return parsed.success ? parsed.data.partials : [];
}

export class ProjectConfigurationStore {
  constructor(
    private readonly database: Database,
    private readonly projectId: string,
    private readonly daemonAgentValidator?: DaemonAgentConfigurationValidator,
  ) {}

  async validateBundle(
    files: readonly HubBundleFile[],
  ): Promise<{ valid: true } | { valid: false; validationErrors: unknown }> {
    const project = await this.database.findProjectById(this.projectId);
    if (project === undefined) {
      return {
        valid: false,
        validationErrors: { formErrors: ["unresolved organization resources: project"] },
      };
    }
    return validateHubBundleForOrganization(
      this.database,
      project.organizationId,
      files,
      this.daemonAgentValidator,
    );
  }

  async insertManualBundleRevision(input: {
    files: readonly HubBundleFile[];
    userId: string | null;
    sourceEvidence?: unknown;
  }): Promise<ProjectConfigurationRevisionRecord> {
    const bundle = compileHubBundle(input.files);
    const prepared = await prepareCompiledRevision(this.database, this.projectId, {
      configuration: bundle.configuration,
      agentValidationTargets: bundle.agentValidationTargets,
      daemonAgentValidator: this.daemonAgentValidator,
    });
    return this.database.insertProjectConfigurationRevision({
      projectId: this.projectId,
      sourceKind: "manual",
      sourceEvidence: addBundleEvidence(
        input.sourceEvidence ?? { kind: "manual", userId: input.userId },
        bundle,
      ),
      rawYaml: bundle.files.find(({ path }) => path === HUB_RESOURCE_PATH)?.content ?? null,
      normalizedConfiguration: prepared.normalizedConfiguration,
      ...(prepared.validationErrors === undefined
        ? {}
        : { validationErrors: prepared.validationErrors }),
      contentHash: prepared.contentHash,
      createdByUserId: input.userId,
    });
  }

  async insertGitHubBundleRevision(input: {
    files: readonly HubBundleFile[];
    githubConnectionId: string;
    githubRepositoryId: number;
    githubRepositoryFullName: string;
    githubDefaultBranch: string;
    commitSha: string;
    webhookDeliveryId: string | null;
    validationErrors?: unknown;
  }): Promise<ProjectConfigurationRevisionRecord> {
    const bundle = compileHubBundle(input.files);
    const prepared =
      input.validationErrors === undefined
        ? await prepareCompiledRevision(this.database, this.projectId, {
            configuration: bundle.configuration,
            agentValidationTargets: bundle.agentValidationTargets,
            daemonAgentValidator: this.daemonAgentValidator,
          })
        : {
            normalizedConfiguration: bundle.configuration,
            contentHash: bundle.authoredHash,
            validationErrors: input.validationErrors,
          };
    return this.database.insertProjectConfigurationRevision({
      projectId: this.projectId,
      sourceKind: "github",
      sourceEvidence: addBundleEvidence(
        {
          kind: "github",
          githubConnectionId: input.githubConnectionId,
          githubRepositoryId: input.githubRepositoryId,
          githubRepositoryFullName: input.githubRepositoryFullName,
          githubDefaultBranch: input.githubDefaultBranch,
          commitSha: input.commitSha,
          path: HUB_RESOURCE_PATH,
          webhookDeliveryId: input.webhookDeliveryId,
        },
        bundle,
      ),
      rawYaml: bundle.files.find(({ path }) => path === HUB_RESOURCE_PATH)?.content ?? null,
      normalizedConfiguration: prepared.normalizedConfiguration,
      ...(prepared.validationErrors === undefined
        ? {}
        : { validationErrors: prepared.validationErrors }),
      contentHash: prepared.contentHash,
    });
  }

  async activate(revisionId: string): Promise<StoredProjectConfiguration> {
    const candidate = await this.database.findProjectConfigurationRevision(
      this.projectId,
      revisionId,
    );
    if (candidate === undefined) throw new Error("configuration revision not found");
    const configuration = parseProjectConfiguration(candidate);
    const bundleFiles = revisionBundleFiles(candidate);
    if (bundleFiles.length === 0) {
      throw new Error("configuration revision has no authored bundle");
    }
    const bundle = compileHubBundle(bundleFiles);
    const validationErrors = await validateNamedAgents(
      configuration,
      bundle.agentValidationTargets,
      this.daemonAgentValidator,
    );
    if (validationErrors !== undefined) {
      throw new ConfigurationActivationValidationError(validationErrors);
    }
    const routes = await compileTriggerRoutes(this.database, this.projectId, configuration);
    const revision = await this.database.activateProjectConfigurationRevision(
      this.projectId,
      revisionId,
      routes,
    );
    return { revision, configuration };
  }

  async rollback(): Promise<StoredProjectConfiguration> {
    const target = await this.database.findProjectConfigurationRollbackTarget(this.projectId);
    if (target === undefined) throw new Error("configuration rollback target not found");
    const configuration = parseProjectConfiguration(target);
    const routes = await compileTriggerRoutes(this.database, this.projectId, configuration);
    const revision = await this.database.rollbackProjectConfiguration(
      this.projectId,
      target.id,
      routes,
    );
    return { revision, configuration };
  }

  async getActive(): Promise<StoredProjectConfiguration | undefined> {
    const revision = await this.database.findActiveProjectConfiguration(this.projectId);
    return revision === undefined
      ? undefined
      : { revision, configuration: parseProjectConfiguration(revision) };
  }

  async getRevision(revisionId: string): Promise<StoredProjectConfiguration | undefined> {
    const revision = await this.database.findProjectConfigurationRevision(
      this.projectId,
      revisionId,
    );
    return revision === undefined
      ? undefined
      : { revision, configuration: parseProjectConfiguration(revision) };
  }

  async switchToManual(userId: string): Promise<StoredProjectConfiguration> {
    const active = await this.database.findActiveProjectConfiguration(this.projectId);
    if (active === undefined) throw new Error("active configuration not found");
    const files = revisionBundleFiles(active);
    if (files.length === 0) throw new Error("active configuration has no authored bundle");
    const bundle = compileHubBundle(files, { allowStoredLinearWildcard: true });
    const rawYaml =
      bundle.files.find(({ path }) => path === HUB_RESOURCE_PATH)?.content ??
      dump(active.normalizedConfiguration, { noRefs: true, lineWidth: -1 });
    const configuration = parseProjectConfiguration(active);
    const routes = await compileTriggerRoutes(this.database, this.projectId, configuration);
    const revision = await this.database.switchProjectConfigurationToManual({
      projectId: this.projectId,
      userId,
      rawYaml,
      normalizedConfiguration: active.normalizedConfiguration,
      contentHash: compiledConfigurationHash(configuration),
      bundle: { authoredHash: bundle.authoredHash, files: bundle.files },
      routes,
    });
    return { revision, configuration: parseProjectConfiguration(revision) };
  }
}

export async function validateHubBundleForOrganization(
  database: Database,
  organizationId: string,
  files: readonly HubBundleFile[],
  daemonAgentValidator?: DaemonAgentConfigurationValidator,
): Promise<{ valid: true } | { valid: false; validationErrors: unknown }> {
  let bundle: CompiledHubBundle;
  try {
    bundle = compileHubBundle(files);
  } catch (error) {
    return { valid: false, validationErrors: formatConfigurationError(error) };
  }
  const prepared = await prepareCompiledRevisionForOrganization(database, organizationId, {
    configuration: bundle.configuration,
    agentValidationTargets: bundle.agentValidationTargets,
    daemonAgentValidator,
  });
  return prepared.validationErrors === undefined
    ? { valid: true }
    : { valid: false, validationErrors: prepared.validationErrors };
}

export function parseProjectConfiguration(
  revision: ProjectConfigurationRevisionRecord,
): CompiledProjectConfiguration {
  const configuration = parseCompiledHubConfig(revision.normalizedConfiguration);
  // Migrate the newly introduced default at the authored-document boundary. Existing
  // execution launch intents remain untouched and finish with their original contract.
  const document = triggerDocument(revision);
  if (document !== undefined) {
    const { steps } = normalizeSteps(document);
    return toProjectConfiguration({
      ...configuration,
      triggers: configuration.triggers.map((trigger) => ({
        ...trigger,
        steps: trigger.steps.map((step, index) => withAuthoredContinuation(step, steps[index])),
      })),
    });
  }
  return toProjectConfiguration(configuration);
}

function withAuthoredContinuation(
  step: CompiledStep,
  authored: TriggerStep | undefined,
): CompiledStep {
  if (!isAgentStep(step) || authored === undefined || !isAuthoredAgentStep(authored)) return step;
  return { ...step, continuation: step.continuation ?? stepContinuation(authored) };
}

/**
 * The name the user gave the trigger a revision was compiled from. A trigger document compiles
 * each of its events under an internal name that only the store uses. Undefined when the compiled
 * trigger names are the authored ones: a project's own configuration, or a preserved legacy workflow.
 */
export function triggerDocumentName(revision: ProjectConfigurationRevisionRecord) {
  return triggerDocument(revision)?.name;
}

function triggerDocument(revision: ProjectConfigurationRevisionRecord) {
  const adapter = z
    .object({ kind: z.literal("organization_trigger_adapter") })
    .safeParse(revision.sourceEvidence);
  if (!adapter.success) return undefined;
  if (revision.rawYaml === null)
    throw new Error("Trigger revision is missing its authored document");
  // Preserved legacy workflows share the adapter but retain their original run policy.
  const legacy = z.object({ legacy_multistep: z.object({}) }).safeParse(loadYaml(revision.rawYaml));
  if (legacy.success) return undefined;
  return parseTriggerDocument(revision.rawYaml);
}

function activatedDaemon({ name, daemonId }: { name: string; daemonId?: string | undefined }) {
  if (daemonId === undefined) {
    throw new Error("active configuration contains an uncompiled daemon reference");
  }
  return { name, daemonId };
}

function toProjectConfiguration(configuration: CompiledHubConfig): CompiledProjectConfiguration {
  const environments = configuration.environments.map((environment) => {
    if (environment.kind !== "daemon") return environment;
    if (environment.daemonId === undefined) {
      throw new Error("active configuration contains an uncompiled daemon reference");
    }
    const { daemons, ...single } = environment;
    return {
      ...single,
      daemonId: environment.daemonId,
      ...(daemons === undefined ? {} : { daemons: daemons.map(activatedDaemon) }),
    };
  });
  return { environments, triggers: configuration.triggers };
}

type RevisionCompilationInput = Pick<
  CompiledHubBundle,
  "configuration" | "agentValidationTargets"
> & {
  daemonAgentValidator: DaemonAgentConfigurationValidator | undefined;
};

async function prepareCompiledRevision(
  database: Database,
  projectId: string,
  input: RevisionCompilationInput,
): Promise<Extract<PreparedRevision, { kind: "compiled" }>> {
  const { configuration } = input;
  const project = await database.findProjectById(projectId);
  if (project === undefined) {
    return {
      kind: "compiled",
      normalizedConfiguration: configuration,
      contentHash: compiledConfigurationHash(configuration),
      validationErrors: { formErrors: ["unresolved organization resources: project"] },
    };
  }
  return prepareCompiledRevisionForOrganization(database, project.organizationId, input);
}

async function prepareCompiledRevisionForOrganization(
  database: Database,
  organizationId: string,
  { configuration, agentValidationTargets, daemonAgentValidator }: RevisionCompilationInput,
): Promise<Extract<PreparedRevision, { kind: "compiled" }>> {
  const compiled = await resolveCompiledConfiguration(database, organizationId, configuration);
  if (!compiled.success) {
    return {
      kind: "compiled",
      normalizedConfiguration: compiled.configuration,
      contentHash: compiledConfigurationHash(compiled.configuration),
      validationErrors: compiled.validationErrors ?? { formErrors: [], issues: compiled.issues },
    };
  }
  const validationErrors = await validateNamedAgents(
    compiled.configuration,
    agentValidationTargets,
    daemonAgentValidator,
  );
  return {
    kind: "compiled",
    normalizedConfiguration: compiled.configuration,
    contentHash: compiledConfigurationHash(compiled.configuration),
    ...(validationErrors === undefined ? {} : { validationErrors }),
  };
}

export class ConfigurationActivationValidationError extends Error {
  constructor(readonly validationErrors: ConfigurationValidationErrors) {
    super("configuration is not valid for the selected daemon");
    this.name = "ConfigurationActivationValidationError";
  }
}

async function validateNamedAgents(
  configuration: CompiledProjectConfiguration,
  targets: readonly HubBundleAgentValidationTarget[],
  validator: DaemonAgentConfigurationValidator | undefined,
): Promise<ConfigurationValidationErrors | undefined> {
  if (targets.length === 0) return undefined;
  const daemonByEnvironment = new Map(
    configuration.environments.flatMap((environment) =>
      environment.kind === "daemon" ? [[environment.name, environment] as const] : [],
    ),
  );
  if (validator === undefined) {
    return {
      formErrors: [],
      issues: [
        {
          path: [HUB_RESOURCE_PATH, "agents"],
          message: "the selected daemon provider-validation capability is unavailable",
        },
      ],
    };
  }
  const validations: Array<Promise<readonly { path: (string | number)[]; message: string }[]>> = [];
  for (const { name, agent, environmentNames } of targets) {
    for (const environmentName of environmentNames) {
      const environment = daemonByEnvironment.get(environmentName);
      if (environment === undefined) continue;
      const { daemonId, cwd } = environment;
      validations.push(
        validator.validateAgentConfiguration(daemonId, agent, { cwd }).then(
          (result) =>
            result.valid
              ? []
              : result.issues.map((entry) => ({
                  path: [HUB_RESOURCE_PATH, "agents", name, ...entry.path],
                  message: entry.message,
                })),
          (error: unknown) => [
            {
              path: [HUB_RESOURCE_PATH, "agents", name],
              message:
                error instanceof Error
                  ? `selected daemon could not validate this agent: ${error.message}`
                  : "selected daemon could not validate this agent",
            },
          ],
        ),
      );
    }
  }
  const issues = (await Promise.all(validations)).flat();
  return issues.length === 0 ? undefined : { formErrors: [], issues };
}

interface PreparedRevision {
  kind: "compiled";
  normalizedConfiguration: CompiledHubConfig;
  contentHash: string;
  validationErrors?: unknown;
}

type CompileConfigurationResult =
  | { success: true; configuration: CompiledProjectConfiguration }
  | {
      success: false;
      kind: "compiled";
      configuration: CompiledHubConfig;
      issues: readonly {
        path: readonly (string | number)[];
        message: string;
      }[];
      validationErrors?: unknown;
    };

async function resolveCompiledConfiguration(
  database: Database,
  organizationId: string,
  configuration: CompiledHubConfig,
): Promise<CompileConfigurationResult> {
  const daemons = (await database.listDaemonsForOrganization(organizationId)).filter(
    ({ status, permissions }) => status === "active" && permissions.includes("hub.execute"),
  );
  const resolutions = await resolveDaemonNames(database, organizationId, configuration);
  const daemonIssues = unknownDaemonIssues(
    resolutions,
    daemons.map(({ slug }) => slug),
  );
  const triggerCompilation = await compileTriggers(
    database,
    organizationId,
    configuration.triggers,
  );
  const issues = [...daemonIssues, ...triggerCompilation.issues];
  if (issues.length > 0) {
    return { success: false, kind: "compiled", issues, configuration };
  }
  const resolvedConfiguration: CompiledHubConfig = {
    ...configuration,
    environments: resolutions.map(resolveEnvironment),
    triggers: triggerCompilation.triggers,
  };
  return {
    success: true,
    configuration: toProjectConfiguration(parseCompiledHubConfig(resolvedConfiguration)),
  };
}

/** Every daemon each environment names, looked up in the order it is written. */
function resolveDaemonNames(
  database: Database,
  organizationId: string,
  configuration: CompiledHubConfig,
): Promise<EnvironmentResolution[]> {
  return Promise.all(
    configuration.environments.map(async (environment) => {
      if (environment.kind !== "daemon") return { environment, daemons: [] };
      const names = environment.daemons?.map(({ name }) => name) ?? [environment.daemon];
      return {
        environment,
        daemons: await Promise.all(
          names.map(async (name) => ({
            name,
            daemon: await database.findDaemonBySlugForOrganization(organizationId, name),
          })),
        ),
      };
    }),
  );
}

function unknownDaemonIssues(
  resolutions: readonly EnvironmentResolution[],
  known: readonly string[],
) {
  const candidates = formatCandidates(known);
  return resolutions.flatMap(({ environment, daemons }) =>
    daemons.flatMap(({ name, daemon }, index) => {
      if (daemon?.permissions.includes("hub.execute") === true) return [];
      const path = [HUB_RESOURCE_PATH, "environments", environment.name, "daemon"];
      return [
        {
          path: daemons.length > 1 ? [...path, index] : path,
          message: `"${name}" does not match any daemon (${candidates})`,
        },
      ];
    }),
  );
}

/** Organization-level seam used by the self-contained trigger store. */
export async function resolveTriggerConfigurationForOrganization(
  database: Database,
  organizationId: string,
  configuration: CompiledHubConfig,
): Promise<
  | {
      success: true;
      configuration: CompiledProjectConfiguration;
      routes: readonly {
        provider: ConnectionProvider;
        connectionId: string;
        resourceId: string | null;
        configuredEventName: string;
      }[];
    }
  | {
      success: false;
      configuration: CompiledHubConfig;
      issues: readonly {
        path: readonly (string | number)[];
        message: string;
      }[];
    }
> {
  const resolved = await resolveCompiledConfiguration(database, organizationId, configuration);
  if (!resolved.success) {
    return {
      success: false,
      configuration: resolved.configuration,
      issues: resolved.issues,
    };
  }
  const compiled = await compileTriggers(database, organizationId, resolved.configuration.triggers);
  if (compiled.issues.length > 0) {
    return {
      success: false,
      configuration: resolved.configuration,
      issues: compiled.issues,
    };
  }
  const eventByInternalName = new Map(
    compiled.triggers.map((trigger) => [trigger.name, trigger.on] as const),
  );
  return {
    success: true,
    configuration: { ...resolved.configuration, triggers: compiled.triggers },
    routes: compiled.routes.map((route) => ({
      provider: route.provider,
      connectionId: route.connectionId,
      resourceId: route.resourceId,
      configuredEventName: eventByInternalName.get(route.triggerName) ?? route.triggerName,
    })),
  };
}

function formatConfigurationError(error: unknown): ConfigurationValidationErrors {
  if (error instanceof z.ZodError) return configurationValidationErrors(error);
  return {
    formErrors: [error instanceof Error ? error.message : "invalid configuration"],
    fieldErrors: {},
  };
}

function resolveEnvironment(
  resolution: EnvironmentResolution,
): CompiledHubConfig["environments"][number] {
  const { environment, daemons } = resolution;
  const [first] = daemons;
  if (environment.kind !== "daemon" || first?.daemon === undefined) return environment;
  return {
    ...environment,
    daemonId: first.daemon.id,
    ...(environment.daemons === undefined
      ? {}
      : {
          daemons: daemons.flatMap(({ name, daemon }) =>
            daemon === undefined ? [] : [{ name, daemonId: daemon.id }],
          ),
        }),
  };
}

interface EnvironmentResolution {
  environment: CompiledHubConfig["environments"][number];
  daemons: readonly {
    name: string;
    daemon: { id: string; permissions: readonly string[] } | undefined;
  }[];
}

async function compileTriggerRoutes(
  database: Database,
  projectId: string,
  configuration: CompiledProjectConfiguration,
): Promise<ProjectTriggerRoute[]> {
  const project = await database.findProjectById(projectId);
  if (project === undefined) throw new Error("project not found");
  const routes = await compileTriggers(database, project.organizationId, configuration.triggers);
  if (routes.issues.length > 0)
    throw new Error(routes.issues.map(({ message }) => message).join("; "));
  return routes.routes;
}

type ConnectionUsage = Awaited<ReturnType<Database["organizationConnectionUsage"]>>;

interface TriggerCompilation {
  triggers: CompiledTrigger[];
  routes: ProjectTriggerRoute[];
  issues: { path: readonly (string | number)[]; message: string }[];
}

interface TriggerResolution {
  trigger: CompiledTrigger;
  provider: ConnectionProvider;
  filter: CompiledTrigger["filters"];
  candidates: ReturnType<typeof connectionCandidates>;
}

async function compileTriggers(
  database: Database,
  organizationId: string,
  triggers: readonly CompiledTrigger[],
): Promise<TriggerCompilation> {
  const usage = await database.organizationConnectionUsage(organizationId);
  const compilation: TriggerCompilation = { triggers: [], routes: [], issues: [] };

  for (const trigger of triggers) {
    const provider = providerForEvent(trigger.on);
    if (provider === undefined) {
      compilation.triggers.push(trigger);
      continue;
    }
    const pending = prepareTriggerResolution(trigger, provider, usage, compilation);
    if (pending === undefined) continue;
    const { authored, candidates } = pending;
    const resolved = await resolveResource({
      database,
      organizationId,
      provider,
      resource: authored,
      allowedConnectionIds: new Set(candidates.map((connection) => connection.id)),
    });
    if (resolved === undefined || "conflict" in resolved) {
      compilation.issues.push({
        path: triggerFilterPath(trigger, resourceField(provider)),
        message:
          resolved?.conflict ??
          `"${authored}" does not match any ${resourceLabel(provider)} (${await formatResourceCandidates(
            database,
            organizationId,
            provider,
            candidates,
          )})`,
      });
      continue;
    }
    addResolvedTrigger(pending, resolved, compilation);
  }
  return compilation;
}

function prepareTriggerResolution(
  trigger: CompiledTrigger,
  provider: ConnectionProvider,
  usage: ConnectionUsage,
  compilation: TriggerCompilation,
): (TriggerResolution & { authored: string }) | undefined {
  const filter = trigger.filters;
  if (filter?.connectionId !== undefined && filter.resourceId !== undefined) {
    compilation.triggers.push(trigger);
    compilation.routes.push({
      provider,
      connectionId: filter.connectionId,
      resourceId: filter.resourceId,
      triggerName: trigger.name,
    });
    return undefined;
  }
  const authored = readAuthoredResource(provider, filter);
  const candidates = connectionCandidates(provider, usage, filter);
  const authoredConnection = filter?.connection;
  if (typeof authoredConnection === "string" && candidates.length === 0) {
    compilation.issues.push({
      path: triggerFilterPath(trigger, "connection"),
      message: `"${authoredConnection}" does not match any ${providerLabel(provider)} connection (${formatConnectionCandidates(provider, usage[provider])})`,
    });
    return undefined;
  }
  const resolution = { trigger, provider, filter, candidates };
  const pending = authored === undefined ? undefined : { ...resolution, authored };
  if (pending === undefined) addUnscopedTrigger(resolution, authoredConnection, compilation);
  return pending;
}

function addUnscopedTrigger(
  { trigger, provider, filter, candidates }: TriggerResolution,
  authoredConnection: string | undefined,
  compilation: TriggerCompilation,
): void {
  let nextFilter = filter;
  if (typeof authoredConnection === "string" && filter !== undefined) {
    const candidate = candidates[0];
    if (candidate !== undefined) nextFilter = { ...filter, connectionId: candidate.id };
  }
  compilation.triggers.push({
    ...trigger,
    ...(nextFilter === undefined ? {} : { filters: nextFilter }),
  });
  for (const connection of candidates) {
    compilation.routes.push({
      provider,
      connectionId: connection.id,
      resourceId: null,
      triggerName: trigger.name,
    });
  }
}

interface ResolvedResource {
  connectionId: string;
  resourceId: string;
}

function addResolvedTrigger(
  { trigger, provider, filter }: TriggerResolution,
  resolved: ResolvedResource,
  compilation: TriggerCompilation,
): void {
  const resolvedFilter =
    provider === "github" ? filter : { ...filter, [resourceField(provider)]: resolved.resourceId };
  const nextFilter: CompiledTriggerFilter = {
    ...resolvedFilter,
    connectionId: resolved.connectionId,
    resourceId: resolved.resourceId,
  };
  compilation.triggers.push({ ...trigger, filters: nextFilter });
  compilation.routes.push({
    provider,
    connectionId: resolved.connectionId,
    resourceId: resolved.resourceId,
    triggerName: trigger.name,
  });
}

function providerForEvent(eventName: string): ConnectionProvider | undefined {
  // Polled with a Hub-level token: no connection and no repository resolution.
  if (eventName === "github.notification") return undefined;
  const provider = eventName.slice(0, eventName.indexOf("."));
  return provider === "github" ||
    provider === "slack" ||
    provider === "discord" ||
    provider === "linear"
    ? provider
    : undefined;
}

function readAuthoredResource(
  provider: ConnectionProvider,
  filters: CompiledTrigger["filters"] | undefined,
): string | undefined {
  if (filters === undefined) return undefined;
  let value: string | undefined;
  if (provider === "github") value = filters.repo;
  else if (provider === "slack") value = filters.workspace;
  else if (provider === "discord") value = filters.guild;
  else value = filters.project;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function connectionCandidates(
  provider: ConnectionProvider,
  usage: ConnectionUsage,
  filters: CompiledTrigger["filters"] | undefined,
) {
  const connections = usage[provider];
  const authoredSlug = filters?.["connection"];
  if (typeof authoredSlug !== "string") return connections;
  return connections.filter((connection) => connection.slug === authoredSlug);
}

interface ResourceResolutionInput {
  database: Database;
  organizationId: string;
  provider: ConnectionProvider;
  resource: string;
  allowedConnectionIds: ReadonlySet<string>;
}

async function resolveResource({
  database,
  organizationId,
  provider,
  resource,
  allowedConnectionIds,
}: ResourceResolutionInput): Promise<ResolvedResource | ResourceConflict | undefined> {
  if (provider === "github") {
    return resolveGitHubResource(
      await database.listGitHubRepositories(organizationId),
      resource,
      allowedConnectionIds,
    );
  }
  const usage = await database.organizationConnectionUsage(organizationId);
  if (provider === "linear") {
    const connections = usage.linear.filter(({ id }) => allowedConnectionIds.has(id));
    const connection = connections.length === 1 ? connections[0] : undefined;
    return connection === undefined
      ? undefined
      : { connectionId: connection.id, resourceId: resource };
  }
  return resolveChatResource(usage, provider, resource, allowedConnectionIds);
}

function resolveGitHubResource(
  repositories: Awaited<ReturnType<Database["listGitHubRepositories"]>>,
  resource: string,
  allowedConnectionIds: ReadonlySet<string>,
): ResolvedResource | undefined {
  const matches = repositories.filter(
    (repository) =>
      repository.fullName === resource && allowedConnectionIds.has(repository.connectionId),
  );
  const repository = matches.length === 1 ? matches[0] : undefined;
  return repository === undefined
    ? undefined
    : { connectionId: repository.connectionId, resourceId: String(repository.repositoryId) };
}

interface ResourceConflict {
  conflict: string;
}

interface ChatConnection {
  connectionId: string;
  slug: string;
  resourceId: string;
}

function chatConnections(
  usage: ConnectionUsage,
  provider: "slack" | "discord",
  allowedConnectionIds: ReadonlySet<string>,
): ChatConnection[] {
  const connections =
    provider === "slack"
      ? usage.slack.map(({ id, slug, teamId }) => ({ connectionId: id, slug, resourceId: teamId }))
      : usage.discord.map(({ id, slug, guildId }) => ({
          connectionId: id,
          slug,
          resourceId: guildId,
        }));
  return connections.filter(({ connectionId }) => allowedConnectionIds.has(connectionId));
}

/** A workspace or server ID is matched first. The connection slug stays accepted for older files. */
function resolveChatResource(
  usage: ConnectionUsage,
  provider: "slack" | "discord",
  resource: string,
  allowedConnectionIds: ReadonlySet<string>,
): ResolvedResource | ResourceConflict | undefined {
  const connections = chatConnections(usage, provider, allowedConnectionIds);
  const byId = connections.find(({ resourceId }) => resourceId === resource);
  const bySlug = connections.find(({ slug }) => slug === resource);
  if (byId !== undefined && bySlug !== undefined && byId.connectionId !== bySlug.connectionId) {
    const idName = provider === "slack" ? "workspace ID" : "server ID";
    return {
      conflict: `"${resource}" is the ${idName} of ${providerLabel(provider)} connection "${byId.slug}" and the slug of connection "${bySlug.slug}". Set filters.connection to choose one.`,
    };
  }
  const match = byId ?? bySlug;
  return match === undefined
    ? undefined
    : { connectionId: match.connectionId, resourceId: match.resourceId };
}

function triggerFilterPath(trigger: CompiledTrigger, field: string): readonly (string | number)[] {
  return [trigger.sourceFile ?? ".paseo/workflows", "filters", field];
}

function resourceField(provider: ConnectionProvider): "repo" | "workspace" | "guild" | "project" {
  if (provider === "github") return "repo";
  if (provider === "slack") return "workspace";
  return provider === "discord" ? "guild" : "project";
}

function providerLabel(provider: ConnectionProvider): string {
  if (provider === "github") return "GitHub";
  if (provider === "slack") return "Slack";
  return provider === "discord" ? "Discord" : "Linear";
}

function resourceLabel(provider: ConnectionProvider): string {
  if (provider === "github") return "GitHub repository";
  if (provider === "linear") return "Linear project";
  return `${providerLabel(provider)} connection`;
}

function formatCandidates(candidates: readonly string[]): string {
  return candidates.length === 0 ? "connected: none" : `connected: ${candidates.join(", ")}`;
}

function formatConnectionCandidates(
  provider: ConnectionProvider,
  connections: readonly {
    id: string;
    slug: string;
    guildName?: string;
    teamName?: string;
    linearOrganizationName?: string;
  }[],
): string {
  return formatCandidates(
    connections.map((connection) => {
      if (provider === "discord" && connection.guildName !== undefined)
        return `${connection.slug} "${connection.guildName}"`;
      if (provider === "slack" && connection.teamName !== undefined)
        return `${connection.slug} "${connection.teamName}"`;
      if (provider === "linear" && connection.linearOrganizationName !== undefined)
        return `${connection.slug} "${connection.linearOrganizationName}"`;
      return connection.slug;
    }),
  );
}

async function formatResourceCandidates(
  database: Database,
  organizationId: string,
  provider: ConnectionProvider,
  connections: readonly {
    id: string;
    slug: string;
    guildName?: string;
    teamName?: string;
    linearOrganizationName?: string;
  }[],
): Promise<string> {
  if (provider !== "github") return formatConnectionCandidates(provider, connections);
  const connectionIds = new Set(connections.map(({ id }) => id));
  return formatCandidates(
    (await database.listGitHubRepositories(organizationId))
      .filter(({ connectionId }) => connectionIds.has(connectionId))
      .map(({ fullName }) => fullName),
  );
}
