import { OrganizationTriggerNotFoundError } from "../db/errors.js";
import type {
  Database,
  DeletedOrganizationTriggerRecord,
  OrganizationTriggerRecord,
  OrganizationTriggerRevisionRecord,
} from "../db/types.js";
import {
  resolveTriggerConfigurationForOrganization,
  type CompiledProjectConfiguration,
  type DaemonAgentConfigurationValidator,
} from "../configuration/store.js";
import {
  compileTriggerDocument,
  parseTriggerDocument,
  TriggerDocumentError,
  type CompiledTriggerDocument,
  type TriggerDocument,
  type TriggerDocumentErrorOptions,
  type TriggerDocumentIssue,
} from "./configuration/index.js";
import { documentAgents, isAgentStep, type TriggerAgentRun } from "./configuration/schema.js";
import { normalizeSteps } from "./configuration/steps.js";
import {
  supportsUnattendedRuns,
  unattendedModeRefusal,
  unattendedProviderRefusal,
} from "./configuration/unattended.js";
import { withEnabled } from "./enabled.js";

export interface SaveTriggerInput {
  triggerId?: string;
  yaml: string;
  userId: string | null;
  sourceKind?: "manual" | "github";
  sourceEvidence?: unknown;
}

type AuthoredAgent = Extract<TriggerAgentRun["agent"], { provider: string }>;

export class OrganizationTriggerStore {
  constructor(
    private readonly database: Database,
    private readonly organizationId: string,
    /**
     * The daemon's own answer about an agent. Provider, model, mode, thinking option, and options
     * are facts about the daemon that will run the trigger, not about the document, so the store
     * asks that daemon before anything is stored.
     */
    private readonly agentValidator: DaemonAgentConfigurationValidator,
  ) {}

  list(): Promise<OrganizationTriggerRecord[]> {
    return this.database.listOrganizationTriggers(this.organizationId);
  }

  listDeleted(): Promise<DeletedOrganizationTriggerRecord[]> {
    return this.database.listDeletedOrganizationTriggers(this.organizationId);
  }

  async delete(triggerId: string): Promise<void> {
    await this.database.deleteOrganizationTrigger(this.organizationId, triggerId);
  }

  find(triggerId: string): Promise<OrganizationTriggerRecord | undefined> {
    return this.database.findOrganizationTrigger(this.organizationId, triggerId);
  }

  async activeRevision(
    trigger: OrganizationTriggerRecord,
  ): Promise<OrganizationTriggerRevisionRecord> {
    if (trigger.organizationId !== this.organizationId) {
      throw new OrganizationTriggerNotFoundError();
    }
    const revision = await this.database.findOrganizationTriggerRevision(
      trigger.id,
      trigger.activeRevisionId,
    );
    if (revision === undefined) throw new Error("active trigger revision not found");
    return revision;
  }

  /** `warnings` says what the save could not check, such as a listed daemon that was offline. */
  async save(
    input: SaveTriggerInput,
  ): Promise<OrganizationTriggerRecord & { warnings?: readonly string[] }> {
    const prepared = await this.prepare(input);
    const recurrence = prepared.compiled.authored.on["schedule.tick"]?.recurrence;
    const saved = await this.database.saveOrganizationTrigger({
      organizationId: this.organizationId,
      ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
      ...(recurrence === undefined ? {} : { recurrence }),
      name: prepared.compiled.authored.name,
      enabled: prepared.compiled.authored.enabled,
      format: "single_run",
      yaml: input.yaml,
      normalizedConfiguration: prepared.configuration,
      contentHash: prepared.compiled.authoredHash,
      sourceKind: input.sourceKind ?? "manual",
      sourceEvidence: input.sourceEvidence ?? {
        kind: "manual",
        authoredFormat: "self_contained_trigger_v1",
      },
      createdByUserId: input.userId,
      routes: prepared.compiled.authored.enabled ? prepared.routes : [],
    });
    return prepared.warnings.length === 0 ? saved : { ...saved, warnings: prepared.warnings };
  }

  /**
   * Everything that has to be true before a document becomes a trigger. `previousYaml` is the
   * revision being replaced: an unchanged document skips the authoring contract (a preserved
   * legacy trigger may be re-saved as it is), and a document that keeps its target and agent
   * skips the daemon — a prompt edit does not need the daemon online, a new agent does.
   */
  async validate(yaml: string, options: { previousYaml?: string } = {}) {
    const compiled = compileTriggerDocument(yaml);
    if (options.previousYaml !== yaml) validateAuthoringContract(compiled.authored);
    const resolved = await resolveTriggerConfigurationForOrganization(
      this.database,
      this.organizationId,
      {
        environments: [compiled.environment],
        triggers: compiled.events,
      },
    );
    if (!resolved.success) {
      throw new TriggerDocumentError(authoredResolutionIssues(compiled.authored, resolved.issues));
    }
    const warnings =
      options.previousYaml === undefined || runtimeChanged(options.previousYaml, compiled)
        ? await this.validateAgainstDaemons(compiled, resolved.configuration)
        : [];
    return { compiled, resolved, warnings };
  }

  /**
   * What a save stores. Turning a trigger off changes nothing that runs, so it keeps what is
   * stored and checks nothing: a connection or daemon removed since must not keep it on.
   */
  private async prepare(input: SaveTriggerInput) {
    let previousYaml: string | undefined;
    if (input.triggerId !== undefined) {
      const trigger = await this.find(input.triggerId);
      if (trigger === undefined) throw new OrganizationTriggerNotFoundError();
      const active = await this.activeRevision(trigger);
      if (trigger.enabled && input.yaml === withEnabled(active.yaml, false)) {
        return {
          compiled: compileTriggerDocument(input.yaml),
          configuration: active.normalizedConfiguration,
          routes: [],
          warnings: [],
        };
      }
      previousYaml = active.yaml;
    }
    const { compiled, resolved, warnings } = await this.validate(
      input.yaml,
      previousYaml === undefined ? {} : { previousYaml },
    );
    const { configuration, routes } = resolved;
    return { compiled, configuration, routes, warnings };
  }

  /**
   * Asks every listed daemon about every agent. A daemon that is not connected is skipped with a
   * warning when another one answers; when none is connected there is nothing to check against,
   * and the save is refused as it is for a single target.
   */
  private async validateAgainstDaemons(
    compiled: CompiledTriggerDocument,
    configuration: CompiledProjectConfiguration,
  ): Promise<string[]> {
    const target = configuration.environments.find((environment) => environment.kind === "daemon");
    if (target === undefined) throw new Error("compiled trigger target is missing");
    const issues: TriggerDocumentIssue[] = [];
    const agents = authoredAgents(compiled.authored).filter(({ path, agent }) => {
      const refusal = unattendedRefusal(agent);
      if (refusal !== undefined) {
        issues.push({ path: [...path, refusal.field], message: refusal.message });
      }
      return refusal === undefined;
    });
    const listed = target.daemons ?? [{ name: target.daemon, daemonId: target.daemonId }];
    const answers = await this.askDaemons(listed, agents, {
      cwd: target.cwd,
      path: targetPath(compiled.authored, "daemon"),
    });
    issues.push(...answers.issues);
    const { offline } = answers;
    const [first] = offline;
    if (first !== undefined && offline.length === listed.length) {
      throw daemonCheckError(first.path, first.name, first.error);
    }
    if (issues.length > 0) throw new TriggerDocumentError(issues);
    return offline.map(({ name }) => `${name} is offline, so its agent settings were not checked.`);
  }

  private async askDaemons(
    listed: readonly { name: string; daemonId: string }[],
    agents: ReturnType<typeof authoredAgents>,
    target: { cwd: string; path: readonly (string | number)[] },
  ) {
    const several = listed.length > 1;
    const issues: TriggerDocumentIssue[] = [];
    const offline: OfflineDaemon[] = [];
    for (const [index, { name, daemonId }] of listed.entries()) {
      const path = several ? [...target.path, index] : target.path;
      const refusing = several ? { path, name } : undefined;
      try {
        issues.push(...(await this.daemonIssues(daemonId, agents, target.cwd, refusing)));
      } catch (error) {
        const skippable = several && daemonFailureReason(error) === "daemon_not_connected";
        if (!skippable) throw daemonCheckError(path, name, error);
        offline.push({ name, path, error });
      }
    }
    return { issues, offline };
  }

  /** What one daemon says is wrong with the agents. It throws when it cannot be asked. */
  private async daemonIssues(
    daemonId: string,
    agents: ReturnType<typeof authoredAgents>,
    cwd: string,
    refusing: { path: readonly (string | number)[]; name: string } | undefined,
  ): Promise<TriggerDocumentIssue[]> {
    const issues: TriggerDocumentIssue[] = [];
    for (const { path, agent } of agents) {
      const verdict = await this.agentValidator.validateAgentConfiguration(daemonId, agent, {
        cwd,
      });
      if (!verdict.valid) issues.push(...verdictIssues(verdict.issues, path, refusing));
    }
    return issues;
  }
}

interface OfflineDaemon {
  name: string;
  path: readonly (string | number)[];
  error: unknown;
}

/** Why no daemon could run this agent unattended, whatever its catalog says. */
function unattendedRefusal(
  agent: AuthoredAgent,
): { field: "provider" | "mode"; message: string } | undefined {
  if (!supportsUnattendedRuns(agent.provider)) {
    return {
      field: "provider",
      message: unattendedProviderRefusal(agent.provider),
    };
  }
  const message = unattendedModeRefusal(agent.provider, agent.mode);
  return message === undefined ? undefined : { field: "mode", message };
}

/**
 * A single target's refusal marks the agent's own field. With several daemons it marks the one
 * that refused, and says which field.
 */
function verdictIssues(
  issues: readonly TriggerDocumentIssue[],
  agentPath: readonly (string | number)[],
  refusing: { path: readonly (string | number)[]; name: string } | undefined,
): TriggerDocumentIssue[] {
  return issues.map((issue) => {
    const field = [...agentPath, ...issue.path.map(authoredFieldName)];
    return refusing === undefined
      ? { path: field, message: issue.message }
      : {
          path: refusing.path,
          message: `"${refusing.name}" refuses ${field.join(".")}: ${issue.message}${modelAdvice(field)}`,
        };
  });
}

/** Daemons rarely offer the same models; leaving the model out suits them all. */
function modelAdvice(field: readonly (string | number)[]) {
  return field.at(-1) === "model"
    ? " (To let each daemon use its own, leave the model out: default model in the form.)"
    : "";
}

function daemonCheckError(
  path: readonly (string | number)[],
  slug: string,
  error: unknown,
): TriggerDocumentError {
  return new TriggerDocumentError(
    [{ path, message: daemonUnavailable(slug, error) }],
    daemonCheckFailure(error),
  );
}

/** Every agent the document may launch, each addressed by where it is written. */
function authoredAgents(
  trigger: TriggerDocument,
): readonly { path: readonly (string | number)[]; agent: AuthoredAgent }[] {
  // A script has no agent to check against the daemon.
  return documentAgents(trigger).flatMap(({ path, agent }) =>
    "choices" in agent
      ? Object.entries(agent.choices).map(([name, choice]) => ({
          path: [...path, "choices", name],
          agent: choice,
        }))
      : [{ path, agent }],
  );
}

/** Where the target is written: inside `run` for one step, at the top level for several. */
function targetPath(trigger: TriggerDocument, field: "daemon" | "cwd"): string[] {
  return normalizeSteps(trigger).shorthand ? ["run", "target", field] : ["target", field];
}

/** The target is not a resource in the document, so its daemon problem belongs on the target. */
function authoredResolutionIssues(
  trigger: TriggerDocument,
  issues: readonly TriggerDocumentIssue[],
): TriggerDocumentIssue[] {
  return issues.map((issue) => {
    const [, resource, name, field, ...index] = issue.path;
    return resource === "environments" && name === "target" && field === "daemon"
      ? { ...issue, path: [...targetPath(trigger, "daemon"), ...index] }
      : issue;
  });
}

/** The daemon names fields by its own wire contract; the document names them by its schema. */
function authoredFieldName(segment: string | number): string | number {
  if (segment === "modeId") return "mode";
  if (segment === "providerOptions") return "options";
  return segment;
}

function daemonUnavailable(slug: string, error: unknown): string {
  const reason = daemonFailureReason(error);
  if (reason === "daemon_not_connected") {
    return `"${slug}" is not connected, so Hub cannot check this agent against it. Connect the daemon and save again.`;
  }
  if (reason === "daemon_execution_not_allowed") {
    return `"${slug}" cannot run Hub automations. Run \`paseo hub permissions grant hub.execute\` on it and save again.`;
  }
  return `"${slug}" could not check this agent: ${reason}`;
}

function daemonFailureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The author can fix a daemon that is not connected or not permitted; any other failure is not theirs. */
function daemonCheckFailure(error: unknown): TriggerDocumentErrorOptions {
  const reason = daemonFailureReason(error);
  const authorCanFix =
    reason === "daemon_not_connected" || reason === "daemon_execution_not_allowed";
  return authorCanFix ? {} : { code: "upstreamUnavailable", cause: error };
}

/** Whether the daemon has anything new to say: the target or an agent differs from what runs now. */
function runtimeChanged(previousYaml: string, compiled: CompiledTriggerDocument): boolean {
  let previous: TriggerDocument;
  try {
    previous = parseTriggerDocument(previousYaml);
  } catch {
    return true;
  }
  const runtime = (document: TriggerDocument) => {
    const { target, steps } = normalizeSteps(document);
    return JSON.stringify({
      target,
      agents: steps.flatMap((step) => (isAgentStep(step) ? [step.agent] : [])),
    });
  };
  return runtime(previous) !== runtime(compiled.authored);
}

function validateAuthoringContract(trigger: TriggerDocument): void {
  const issues: Array<{ path: readonly (string | number)[]; message: string }> = [];
  if (!normalizeSteps(trigger).target.cwd.startsWith("/")) {
    issues.push({ path: targetPath(trigger, "cwd"), message: "must be an absolute path" });
  }
  for (const { path, agent } of authoredAgents(trigger)) {
    if (agent.mode === undefined) {
      issues.push({ path: [...path, "mode"], message: "is required for new triggers" });
    }
  }
  if (issues.length > 0) throw new TriggerDocumentError(issues);
}
