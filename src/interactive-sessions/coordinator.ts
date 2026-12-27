import {
  DaemonAgentError,
  type AgentConnection,
  type AgentEvent,
  type AgentSnapshot,
} from "../daemons/agents/index.js";
import { DaemonResponseLostError } from "../daemons/protocol.js";
import type { DaemonConnection } from "../daemons/protocol.js";
import type { DaemonRecord, Database } from "../db/types.js";
import type { EntitlementsService } from "../entitlements/service.js";
import {
  LINEAR_PILOT_FRESH_BODY,
  LinearPilotTurn,
  matchesLinearPilotStop,
  type LinearPilotCommand,
  type LinearPilotFreshDispatch,
  type LinearPilotRetirement,
  type LinearPilotSessionHooks,
  type LinearPilotStart,
  type LinearPilotStopRequest,
  type LinearPilotStop,
  type LinearPilotTarget,
} from "../linear-pilot/session.js";
import type { TimelineScrubber } from "../run-timeline/capture-types.js";
import { surfaceRevision } from "../surfaces/store.js";
import type { SessionEventBus } from "./bus.js";
import {
  LiveSessionTranscript,
  SessionTranscriptNormalizer,
  type RelayedTranscript,
} from "./normalize.js";
import type { InteractiveSessionSettings } from "./settings.js";
import {
  matchesLinearPilotRetirement,
  maxDeliveryAttempts,
  validMessage,
  type AcceptCommandResult,
  type ObservedSessionStateInput,
  type SettleCommandInput,
  type StartSessionInput,
  type StartSessionResult,
} from "./store.js";
import type {
  CommandStatus,
  Delivery,
  RefusalCode,
  SessionCommandRecord,
  SessionPrincipal,
  SessionRecord,
  SessionState,
} from "./types.js";

export type StartCommand = Pick<
  StartSessionInput,
  "profileId" | "profileVersion" | "message" | "participants" | "idempotencyKey"
>;
export interface ControlCommand {
  sessionId: string;
  generation: number;
  idempotencyKey: string;
}
export interface SendCommand extends ControlCommand {
  message: string;
  delivery: Delivery;
}
export interface RetryCommand extends ControlCommand {
  commandId: string;
}
export type CommandOutcome =
  | {
      outcome: "accepted";
      sessionId: string;
      commandId: string;
      status: CommandStatus;
      replayed: boolean;
    }
  | { outcome: "refused"; code: RefusalCode };

export type LinearPilotFreshStartOutcome =
  | Extract<CommandOutcome, { outcome: "refused" }>
  | (Extract<CommandOutcome, { outcome: "accepted" }> &
      (
        | { replayed: true }
        | { replayed: false; dispatch(prompt: string): Promise<LinearPilotFreshDispatch> }
      ));

interface CoordinatorOptions {
  database: Database;
  entitlements: Pick<EntitlementsService, "meterReservation">;
  connectionForDaemon(daemonId: string): DaemonConnection | undefined;
  bus: SessionEventBus;
  settings: InteractiveSessionSettings;
  scrub?: TimelineScrubber;
  scrubValues?: readonly string[];
  shutdownTimeoutMs?: number;
  instanceId: string;
  now?: () => Date;
  bodyCutoff?: (now: Date) => Date | null;
  linearPilot?: LinearPilotSessionHooks;
  reportFailure(error: unknown, operation: string, scope?: object): void;
}

const LEASE_MS = 60_000;
const OFFLINE_STOP_GRACE_MS = 15_000;
const OPEN_STATES: readonly SessionState[] = [
  "starting",
  "running",
  "idle",
  "waiting_permission",
  "stopping",
  "failed",
];
type Lane = "message" | "control" | "observation" | "events";
type DispatchLane = "message" | "control";
interface Scope {
  sessionId: string;
  organizationId: string;
}
type Settlement = Pick<SettleCommandInput, "status" | "failureCode">;

interface Watch {
  agents: AgentConnection;
  transcript: LiveSessionTranscript;
  session: SessionRecord;
  unsubscribe?: () => void;
  turnId?: string | undefined;
  identifiedTurn?: number;
  ready?: Promise<void>;
  pilotIdle?: boolean;
  pilotTurn?: LinearPilotTurn;
  pilotDelivered?: boolean;
}

interface DispatchTimer {
  timeout: NodeJS.Timeout;
  backoff: boolean;
}

interface Worker {
  scope: Scope;
  daemonId: string;
  watched?: Watch | undefined;
  lanes: Partial<Record<Lane, Promise<void>>>;
  timers: Partial<Record<DispatchLane, DispatchTimer>>;
  cursor: number;
  heldStop?: SessionCommandRecord | undefined;
  closing?: boolean;
  offlineStop?: NodeJS.Timeout | undefined;
  pilotCommandId?: string;
  pilotStopRequested?: true;
  pilotStop?: {
    written: boolean;
    end: (exactEnd: boolean) => void;
  };
}

export class InteractiveSessionCoordinator {
  private readonly database: Database;
  private readonly now: () => Date;
  private readonly workers = new Map<string, Worker>();
  private readonly daemonOrganizations = new Map<string, string>();
  private readonly disconnected = new Set<string>();
  private readonly revoked = new Set<string>();
  private readonly tasks = new Set<Promise<void>>();
  private accepting = true;
  private expired = false;
  private shutdown?: Promise<void>;
  private readonly transcript: SessionTranscriptNormalizer;

  constructor(private readonly options: CoordinatorOptions) {
    this.database = options.database;
    this.now = options.now ?? (() => new Date());
    this.transcript = new SessionTranscriptNormalizer(options.scrubValues, options.scrub);
  }

  start(principal: SessionPrincipal, input: StartCommand): Promise<CommandOutcome> {
    return this.intake(this.acceptStart(principal, input));
  }

  private async acceptStart(
    principal: SessionPrincipal,
    input: StartCommand,
    native?: LinearPilotStart,
  ): Promise<CommandOutcome> {
    if (!this.available()) return { outcome: "refused", code: "not_found" };
    const found = await this.database.findSessionProfile(principal.organizationId, input.profileId);
    const checked = checkStartProfile(found, principal, input, native);
    if ("code" in checked) return { outcome: "refused", code: checked.code };
    const daemon = await this.database.findDaemonForOrganization(
      principal.organizationId,
      checked.profile.daemonId,
    );
    if (!canExecute(daemon) || !this.agents(daemon.id))
      return { outcome: "refused", code: "daemon_unavailable" };

    const usage = await this.options.entitlements.meterReservation(
      principal.organizationId,
      "executions.monthly",
    );
    if (native && !(await this.options.linearPilot?.authorizeStart(principal, native)))
      return { outcome: "refused", code: "forbidden" };
    const now = this.now();
    if (!this.available()) return { outcome: "refused", code: "not_found" };
    const result = await this.database.startInteractiveSession({
      profileId: input.profileId,
      profileVersion: input.profileVersion,
      message: input.message,
      idempotencyKey: input.idempotencyKey,
      participants: input.participants,
      ...(native ? { nativeRequester: native.nativeRequester, requireNativeOwner: true } : {}),
      principal,
      usage,
      now,
      bodyCutoff: this.bodyCutoff(now),
      maxActivePerDaemon: this.options.settings.maxActivePerDaemon,
    });
    return this.outcome(result, "message", !native);
  }
  startLinearPilot(principal: SessionPrincipal, input: LinearPilotStart): Promise<CommandOutcome> {
    if (input.message === LINEAR_PILOT_FRESH_BODY)
      return Promise.resolve({ outcome: "refused", code: "invalid_mode" });
    return this.intake(this.acceptStart(principal, { ...input, participants: [] }, input));
  }

  retireLinearPilotTurn(
    principal: SessionPrincipal,
    input: LinearPilotRetirement,
  ): Promise<boolean> {
    return this.intake(this.retireLinearPilot(principal, input));
  }

  private async retireLinearPilot(
    principal: SessionPrincipal,
    input: LinearPilotRetirement,
  ): Promise<boolean> {
    const hooks = this.options.linearPilot;
    if (!hooks || !this.available() || !mayRetirePilot(principal, input)) return false;
    const {
      organizationId,
      sessionId,
      commandId,
      profileId,
      workspaceId,
      generation,
      hubTurn,
      agentId,
    } = input;
    const proof = {
      organizationId,
      sessionId,
      ownerUserId: principal.userId,
      commandId,
      profileId,
      workspaceId,
      generation,
      turn: hubTurn,
      agentId,
    };
    const row = await this.database.findInteractiveSession(organizationId, sessionId);
    if (
      !row ||
      !matchesLinearPilotRetirement(row.session, proof) ||
      !(await hooks.authorize(row.session, commandId, input.expectedBindingGeneration)) ||
      !this.available()
    )
      return false;
    const retired = await this.database.applyInteractiveSessionState({
      ...proof,
      to: "closed",
      now: this.now(),
    });
    if (!retired) return false;

    const worker = this.worker(retired, retired.hubSeq - 1);
    this.clearTimers(worker);
    this.dropWatch(worker);
    this.workers.delete(retired.id);
    await this.publishEvents(worker);
    return true;
  }

  async reserveLinearPilotFreshStart(
    principal: SessionPrincipal,
    input: Omit<LinearPilotStart, "message">,
  ): Promise<LinearPilotFreshStartOutcome> {
    const { profileId, profileVersion, idempotencyKey, nativeRequester } = input;
    const start = {
      profileId,
      profileVersion,
      idempotencyKey,
      nativeRequester: {
        identityId: nativeRequester.identityId,
        workspaceId: nativeRequester.workspaceId,
      },
      message: LINEAR_PILOT_FRESH_BODY,
    };
    const result = await this.intake(
      this.acceptStart(principal, { ...start, participants: [] }, start),
    );
    if (result.outcome === "refused") return result;
    if (result.replayed) return { ...result, replayed: true };
    const scope = {
      organizationId: principal.organizationId,
      sessionId: result.sessionId,
      commandId: result.commandId,
    };
    let used = false;
    return {
      ...result,
      replayed: false,
      dispatch: async (prompt) => {
        if (used) return "unconfirmed";
        used = true;
        if (!validMessage(prompt)) return "unconfirmed";
        return this.intake(this.wakeLinearPilot(scope, prompt));
      },
    };
  }

  async dispatchLinearPilotStart(input: LinearPilotCommand): Promise<void> {
    await this.intake(this.wakeLinearPilot(input));
  }

  private async wakeLinearPilot(
    input: LinearPilotCommand,
    volatilePrompt?: string,
  ): Promise<LinearPilotFreshDispatch> {
    const row = await this.database.findInteractiveSession(input.organizationId, input.sessionId);
    if (row?.session.origin !== "linear" || row.session.state !== "starting") return "unconfirmed";
    const worker = this.worker(row.session, Math.max(0, row.session.hubSeq - 2));
    let proof: LinearPilotFreshDispatch = "unconfirmed";
    await this.enqueue(worker, "message", async () => {
      proof = await this.launchLinearPilot(worker, input.commandId, volatilePrompt);
    });
    return proof;
  }

  stopLinearPilot(input: LinearPilotStopRequest): Promise<LinearPilotStop> {
    return this.intake(this.requestLinearPilotStop(input));
  }

  async activeLinearPilotTurn(input: LinearPilotCommand): Promise<LinearPilotTarget | undefined> {
    const worker = ownedPilotWorker(this.workers.get(input.sessionId), input);
    const held = worker && deliveredPilotTurn(worker, input.commandId);
    if (!worker || !held) return undefined;
    const { watch, target } = held;
    const session = await this.session(worker);
    if (
      !session ||
      !matchesRunningPilot(session, target) ||
      !(await this.authorizeLinearPilot(session, input.commandId, watch.agents)) ||
      !pilotTurnUnchanged(worker, watch, target)
    )
      return undefined;
    return target;
  }
  private async requestLinearPilotStop(input: LinearPilotStopRequest): Promise<LinearPilotStop> {
    const worker = this.workers.get(input.sessionId);
    if (
      !worker ||
      worker.scope.organizationId !== input.organizationId ||
      worker.pilotCommandId !== input.commandId ||
      worker.pilotStopRequested
    )
      return unconfirmedStop();
    let outcome: LinearPilotStop = unconfirmedStop();
    await this.enqueue(worker, "message", async () => {
      try {
        outcome = await this.interruptLinearPilot(worker, input);
      } finally {
        if (worker.pilotStopRequested) this.dropWatch(worker);
      }
    });
    return outcome;
  }

  async sendLinearPilot(input: LinearPilotCommand): Promise<CommandOutcome> {
    const worker = this.workers.get(input.sessionId);
    if (!ownsPilotCommand(worker, input)) return { outcome: "refused", code: "not_found" };
    const session = await this.session(worker);
    const agents = this.agents(worker.daemonId);
    if (!session || !agents || !(await this.authorizeLinearPilot(session, input.commandId, agents)))
      return { outcome: "refused", code: "not_found" };
    if (worker.pilotStopRequested || session.state === "stopping")
      return { outcome: "refused", code: "session_stopping" };
    return { outcome: "refused", code: pilotInputRefusal(worker) };
  }
  private async authorizeLinearPilot(
    session: SessionRecord,
    commandId: string,
    agents: AgentConnection,
    expectedBindingGeneration?: number,
  ): Promise<boolean> {
    const hooks = this.options.linearPilot;
    if (
      !hooks ||
      session.origin !== "linear" ||
      !session.requesterIdentityId ||
      this.agents(session.daemonId) !== agents
    )
      return false;
    const daemon = await this.database.findDaemonForOrganization(
      session.organizationId,
      session.daemonId,
    );
    return (
      canExecute(daemon) &&
      (await hooks.authorize(session, commandId, expectedBindingGeneration)) &&
      this.agents(session.daemonId) === agents
    );
  }

  private async claimLinearPilotStart(
    worker: Worker,
    commandId: string,
    fresh: boolean,
  ): Promise<PilotClaim | undefined> {
    const session = await this.session(worker);
    const agents = this.agents(worker.daemonId);
    if (
      !session ||
      !agents ||
      !isUnstartedPilot(session) ||
      !(await this.authorizeLinearPilot(session, commandId, agents))
    )
      return undefined;
    const command = await this.claimFirstPilotCommand(worker, session, { commandId, fresh });
    return command ? { session, agents, command } : undefined;
  }

  private async claimFirstPilotCommand(
    worker: Worker,
    session: SessionRecord,
    expected: PilotExpectation,
  ): Promise<SessionCommandRecord | undefined> {
    const [initial] = await this.database.listInteractiveSessionMessages(
      session.organizationId,
      session.id,
      { beforeOrdinal: 2, limit: 1 },
      this.bodyCutoff(this.now()),
    );
    if (!isPendingFirstMessage(initial, expected) || worker.pilotStopRequested) return undefined;
    worker.pilotCommandId = expected.commandId;
    const command = await this.claim(worker, "message");
    if (!command) return undefined;
    if (!isExpectedPilotCommand(command, expected)) {
      await this.settle(worker, command, {
        status: "unknown",
        failureCode: "delivery_unconfirmed",
      });
      return undefined;
    }
    return command;
  }

  private async launchLinearPilot(
    worker: Worker,
    commandId: string,
    volatilePrompt?: string,
  ): Promise<LinearPilotFreshDispatch> {
    const fresh = volatilePrompt !== undefined;
    const claimed = await this.claimLinearPilotStart(worker, commandId, fresh);
    if (!claimed) return "unconfirmed";
    try {
      return await this.deliverLinearPilotStart(
        { worker, commandId, fresh, volatilePrompt },
        claimed,
      );
    } catch (error) {
      this.dropWatch(worker);
      await this.settle(worker, claimed.command, {
        status: "unknown",
        failureCode: "delivery_unconfirmed",
      });
      throw error;
    }
  }

  private async deliverLinearPilotStart(
    launch: PilotLaunch,
    claimed: PilotClaim,
  ): Promise<LinearPilotFreshDispatch> {
    const { worker, commandId, fresh, volatilePrompt } = launch;
    const { session, agents, command } = claimed;
    const proceeds = async (record: SessionRecord) =>
      (await this.authorizeLinearPilot(record, commandId, agents)) && !worker.pilotStopRequested;
    if (!(await proceeds(session)) || worker.pilotStopRequested) {
      await this.settle(worker, command, { status: "superseded" });
      return "unconfirmed";
    }
    const bound = await this.ensureAgent(worker, session, agents, {
      authorize: () => proceeds(session),
    });
    if (!bound?.daemonAgentId) throw new DaemonResponseLostError();
    await this.watch(worker, bound, agents, () => proceeds(bound));
    const watch = worker.watched;
    if (!watch || !(await proceeds(bound)) || !pilotStartReady(worker, watch))
      throw new DaemonResponseLostError();
    watch.pilotTurn = this.openPilotTurn(worker, bound, commandId, bound.daemonAgentId);
    const settlement = await this.deliver(agents, bound.daemonAgentId, command, volatilePrompt);
    if (settlement.status !== "delivered") {
      await this.abandonPilotDelivery(worker, command, settlement);
      return "unconfirmed";
    }
    return this.confirmLinearPilotStart(worker, watch, { bound, command, fresh });
  }

  private openPilotTurn(
    worker: Worker,
    bound: SessionRecord,
    commandId: string,
    agentId: string,
  ): LinearPilotTurn {
    const toolSteps = this.options.linearPilot?.toolSteps;
    return new LinearPilotTurn(
      {
        ...worker.scope,
        commandId,
        daemonId: bound.daemonId,
        agentId,
        generation: bound.generation,
        hubTurn: bound.turn + 1,
      },
      toolSteps === undefined ? undefined : { toolSteps, cwd: bound.launch.cwd },
    );
  }

  private async abandonPilotDelivery(
    worker: Worker,
    command: SessionCommandRecord,
    settlement: Settlement,
  ): Promise<void> {
    this.dropWatch(worker);
    await this.settle(
      worker,
      command,
      settlement.status === "unknown"
        ? { status: "unknown", failureCode: "delivery_unconfirmed" }
        : settlement,
    );
  }

  private async confirmLinearPilotStart(
    worker: Worker,
    watch: Watch,
    start: { bound: SessionRecord; command: SessionCommandRecord; fresh: boolean },
  ): Promise<LinearPilotFreshDispatch> {
    const { bound, command, fresh } = start;
    const running = await this.transition(worker, bound, { from: ["starting"], to: "running" });
    const confirmed =
      !fresh ||
      (running !== undefined &&
        (await this.authorizeLinearPilot(running, command.id, watch.agents)) &&
        worker.watched === watch &&
        watch.pilotTurn?.hasPromptEvidence);
    const settled = await this.settle(
      worker,
      command,
      confirmed
        ? { status: "delivered" }
        : { status: "unknown", failureCode: "delivery_unconfirmed" },
    );
    watch.pilotDelivered = Boolean(running && settled && confirmed);
    if (watch.pilotDelivered) return "started";
    this.dropWatch(worker);
    return "unconfirmed";
  }

  private async interruptLinearPilot(
    worker: Worker,
    input: LinearPilotStopRequest,
  ): Promise<LinearPilotStop> {
    if (worker.pilotStopRequested) return unconfirmedStop();
    const held = await this.stoppablePilotTurn(worker, input);
    if (!held || !stopTurnHeld(worker, held)) return unconfirmedStop();
    const { commandId, expectedBindingGeneration } = input;
    worker.pilotStopRequested = true;
    const stopping = await this.transition(worker, held.session, {
      from: ["running"],
      to: "stopping",
    });
    if (
      !stopping ||
      !(await this.authorizeLinearPilot(
        stopping,
        commandId,
        held.watch.agents,
        expectedBindingGeneration,
      )) ||
      !stopTurnHeld(worker, held)
    )
      return unconfirmedStop(held.target);
    return this.awaitLinearPilotStop(worker, held, stopping, expectedBindingGeneration);
  }

  private async stoppablePilotTurn(
    worker: Worker,
    input: LinearPilotStopRequest,
  ): Promise<PilotStopTurn | undefined> {
    const session = await this.session(worker);
    const watch = worker.watched;
    const turn = watch?.pilotTurn;
    if (!watch || !turn) return undefined;
    const target = turn.target;
    if (!target || !stoppableSession(session, target, input)) return undefined;
    const held = { session, watch, turn, target, workspaceId: session.daemonWorkspaceId };
    const authorized = await this.authorizeLinearPilot(
      session,
      input.commandId,
      watch.agents,
      input.expectedBindingGeneration,
    );
    return authorized && stopTurnHeld(worker, held) ? held : undefined;
  }

  private async awaitLinearPilotStop(
    worker: Worker,
    held: PilotStopTurn,
    stopping: SessionRecord,
    bindingGeneration: number,
  ): Promise<LinearPilotStop> {
    const { watch, target, workspaceId } = held;
    const result = Promise.withResolvers<boolean>();
    const stop = { written: false, end: result.resolve };
    worker.pilotStop = stop;
    const timeout = setTimeout(
      () => stop.end(false),
      this.options.linearPilot?.stopTimeoutMs ?? 10_000,
    );
    try {
      // This daemon can only cancel by agent ID. Hub serializes its own writers, but direct
      // Paseo access can still race this request. Never retry a possibly written cancel.
      const request = watch.agents.control(target.agentId, workspaceId, "interrupt", () => {
        stop.written = true;
      });
      // A lost acknowledgement is not evidence either way; only the same live turn can prove end.
      void request.catch(() => {
        if (!stop.written) stop.end(false);
      });
      if (
        !(await result.promise) ||
        !(await this.authorizeLinearPilot(
          stopping,
          target.commandId,
          watch.agents,
          bindingGeneration,
        )) ||
        worker.watched !== watch ||
        !(await this.transition(worker, stopping, {
          from: ["stopping"],
          to: "idle",
          reason: "stopped_by_person",
        }))
      )
        return unconfirmedStop(target);
      return { status: "stopped", target, message: "Stopped." };
    } finally {
      clearTimeout(timeout);
      delete worker.pilotStop;
    }
  }
  send(principal: SessionPrincipal, input: SendCommand): Promise<CommandOutcome> {
    return this.intake(this.acceptMessage(principal, input));
  }

  private async acceptMessage(
    principal: SessionPrincipal,
    input: SendCommand,
  ): Promise<CommandOutcome> {
    if (!this.available()) return { outcome: "refused", code: "not_found" };
    if (await this.isNativeSession(principal, input))
      return { outcome: "refused", code: "forbidden" };
    const usage = await this.options.entitlements.meterReservation(
      principal.organizationId,
      "executions.monthly",
    );
    const now = this.now();
    if (!this.available()) return { outcome: "refused", code: "not_found" };
    const result = await this.database.acceptInteractiveSessionCommand({
      ...input,
      principal,
      usage,
      now,
      bodyCutoff: this.bodyCutoff(now),
      kind: "message",
      maxQueued: this.options.settings.maxQueued,
      maxMessagesPerMinute: this.options.settings.maxMessagesPerMinute,
    });
    return this.outcome(result, "message");
  }

  retry(principal: SessionPrincipal, input: RetryCommand): Promise<CommandOutcome> {
    return this.intake(this.acceptRetry(principal, input));
  }

  private async acceptRetry(
    principal: SessionPrincipal,
    input: RetryCommand,
  ): Promise<CommandOutcome> {
    if (!this.available()) return { outcome: "refused", code: "not_found" };
    if (await this.isNativeSession(principal, input))
      return { outcome: "refused", code: "forbidden" };
    const now = this.now();
    const result = await this.database.acceptInteractiveSessionCommand({
      ...input,
      principal,
      now,
      bodyCutoff: this.bodyCutoff(now),
      kind: "retry",
      maxQueued: this.options.settings.maxQueued,
    });
    if (result.status === "accepted") {
      const worker = this.worker(result.session, Math.max(0, result.session.hubSeq - 1));
      void this.enqueue(worker, "message", async () => this.clearTimer(worker, "message"));
    }
    return this.outcome(result, "message");
  }

  stop(principal: SessionPrincipal, input: ControlCommand): Promise<CommandOutcome> {
    return this.intake(this.control(principal, input, "stop"));
  }

  close(principal: SessionPrincipal, input: ControlCommand): Promise<CommandOutcome> {
    return this.intake(this.control(principal, input, "close"));
  }

  replaceAgent(principal: SessionPrincipal, input: ControlCommand): Promise<CommandOutcome> {
    return this.intake(this.control(principal, input, "replace"));
  }

  private async control(
    principal: SessionPrincipal,
    input: ControlCommand,
    kind: "stop" | "close" | "replace",
  ): Promise<CommandOutcome> {
    if (!this.available()) return { outcome: "refused", code: "not_found" };
    if (await this.isNativeSession(principal, input))
      return { outcome: "refused", code: "forbidden" };
    const now = this.now();
    const result = await this.database.acceptInteractiveSessionCommand({
      ...input,
      principal,
      kind,
      now,
      bodyCutoff: this.bodyCutoff(now),
    });
    if (result.status === "accepted" && (kind === "close" || kind === "replace")) {
      const worker = this.worker(result.session, Math.max(0, result.session.hubSeq - 1));
      this.clearTimers(worker);
      this.dropWatch(worker);
      this.options.bus.clearAgentItems(result.session.id);
      if (kind === "close") worker.closing = true;
      else this.options.bus.publish(result.session.id, { kind: "resync" });
    }
    return this.outcome(result, "control");
  }

  private async isNativeSession(principal: SessionPrincipal, input: ControlCommand) {
    const row = await this.database.findInteractiveSession(
      principal.organizationId,
      input.sessionId,
    );
    return row?.session.origin === "linear";
  }

  private outcome(
    result: StartSessionResult | AcceptCommandResult,
    lane: DispatchLane,
    wake = true,
  ): CommandOutcome {
    if (result.status === "refused") return { outcome: "refused", code: result.code };
    if (wake && result.status !== "replayed") {
      const worker = this.worker(result.session, Math.max(0, result.session.hubSeq - 1));
      void this.publishEvents(worker);
      void this.dispatch(worker, lane);
    }
    return {
      outcome: "accepted",
      sessionId: result.session.id,
      commandId: result.command.id,
      status: result.command.status,
      replayed: result.status === "replayed",
    };
  }

  async begin(): Promise<void> {
    if (!this.available()) return;
    for (const organization of await this.database.listOrganizationsForOperator()) {
      const daemons = await this.database.listDaemonsForOrganization(organization.id);
      await Promise.all(
        daemons.map((daemon) => {
          this.daemonOrganizations.set(daemon.id, organization.id);
          return daemon.status === "revoked"
            ? this.daemonRevoked(daemon)
            : this.recoverDaemon(daemon);
        }),
      );
    }
  }

  async recoverDaemon(daemon: DaemonRecord): Promise<void> {
    if (
      !this.available() ||
      daemon.status !== "active" ||
      !daemon.permissions.includes("hub.execute") ||
      this.revoked.has(daemon.id)
    )
      return;
    this.disconnected.delete(daemon.id);
    const agents = this.agents(daemon.id);
    const recover = agents ? this.recover(daemon.id, agents) : this.recoverOfflineStops(daemon.id);
    await this.track(recover, "recover", { daemonId: daemon.id });
  }

  private async observeRecovered(worker: Worker, agents: AgentConnection): Promise<void> {
    const current = await this.session(worker);
    if (!hasLiveAgent(current)) return;
    await this.inspect(worker, current, agents);
    const observed = await this.session(worker);
    if (hasLiveAgent(observed)) await this.watch(worker, observed, agents);
  }
  private async recoverOfflineStops(daemonId: string): Promise<void> {
    for (const session of await this.daemonSessions(daemonId)) {
      if (session.origin !== "linear" && session.state === "stopping" && !this.agents(daemonId))
        this.scheduleOfflineStop(this.worker(session, session.hubSeq));
    }
  }

  private async recover(daemonId: string, agents: AgentConnection): Promise<void> {
    for (const session of await this.daemonSessions(daemonId)) {
      if (this.agents(daemonId) !== agents) return;
      if (session.state === "failed" || session.origin === "linear") continue;
      const worker = this.worker(session, session.hubSeq);
      this.clearTimers(worker);
      if (session.daemonAgentId) {
        await this.enqueue(worker, "observation", () => this.observeRecovered(worker, agents));
      }
      if (this.agents(daemonId) !== agents) return;
      this.options.bus.publish(session.id, { kind: "connection", online: true });
      this.options.bus.publish(session.id, { kind: "resync" });
      await this.dispatch(worker, "control", true);
      await this.dispatch(worker, "message", true);
    }
    for (const worker of this.workers.values()) {
      if (worker.daemonId === daemonId && worker.closing)
        await this.dispatch(worker, "control", true);
    }
  }

  daemonDisconnected(daemon: DaemonRecord): void {
    if (!this.available()) return;
    this.disconnected.add(daemon.id);
    for (const worker of this.workers.values()) {
      if (worker.daemonId !== daemon.id) continue;
      this.dropWatch(worker);
      this.clearTimers(worker);
      this.scheduleOfflineStop(worker);
    }
    void this.track(this.publishOffline(daemon.id), "disconnect", { daemonId: daemon.id });
  }

  private async publishOffline(daemonId: string): Promise<void> {
    for (const session of await this.daemonSessions(daemonId)) {
      if (!this.disconnected.has(daemonId)) return;
      this.options.bus.publish(session.id, { kind: "connection", online: false });
      this.options.bus.publish(session.id, { kind: "gap", reason: "daemon_disconnected" });
    }
  }

  async daemonRevoked(daemon: DaemonRecord): Promise<void> {
    if (!this.available()) return;
    this.revoked.add(daemon.id);
    this.daemonDisconnected(daemon);
    await this.track(this.failRevoked(daemon.id), "revoke", { daemonId: daemon.id });
  }

  private async failRevoked(daemonId: string): Promise<void> {
    for (const session of await this.daemonSessions(daemonId)) {
      const worker = this.worker(session, session.hubSeq);
      await this.enqueue(worker, "observation", async () => {
        let current = await this.session(worker);
        while (current && current.state !== "closed") {
          if (
            await this.transition(worker, current, {
              from: OPEN_STATES,
              to: "failed",
              reason: "daemon_revoked",
            })
          )
            break;
          current = await this.session(worker);
        }
      });
    }
  }

  stopAccepting(): Promise<void> {
    this.shutdown ??= this.drain();
    return this.shutdown;
  }

  private async drain(): Promise<void> {
    this.accepting = false;
    for (const worker of this.workers.values()) {
      this.clearTimers(worker);
      this.dropWatch(worker);
    }
    let timeout: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        this.expired = true;
        this.reportFailure(
          new Error("Session coordinator shutdown deadline expired"),
          "shutdown",
          {},
        );
        resolve();
      }, this.options.shutdownTimeoutMs ?? 30_000);
    });
    try {
      await Promise.race([this.joinTasks(), deadline]);
    } finally {
      clearTimeout(timeout);
      this.workers.clear();
    }
  }

  private async joinTasks(): Promise<void> {
    while (!this.expired && this.tasks.size > 0) await Promise.all(this.tasks);
  }

  private available(): boolean {
    return this.accepting && this.options.settings.enabled;
  }

  private agents(daemonId: string): AgentConnection | undefined {
    if (!this.available() || this.disconnected.has(daemonId) || this.revoked.has(daemonId))
      return undefined;
    return this.options.connectionForDaemon(daemonId)?.agents;
  }

  private worker(session: SessionRecord, cursor: number): Worker {
    const existing = this.workers.get(session.id);
    if (existing) return existing;
    const { id: sessionId, organizationId, daemonId } = session;
    const worker: Worker = {
      scope: { sessionId, organizationId },
      daemonId,
      lanes: {},
      timers: {},
      cursor,
    };
    this.workers.set(sessionId, worker);
    this.daemonOrganizations.set(daemonId, organizationId);
    return worker;
  }

  private async daemonSessions(daemonId: string): Promise<SessionRecord[]> {
    const known = this.daemonOrganizations.get(daemonId);
    if (known) return this.database.listRecoverableInteractiveSessions(known, daemonId);
    for (const organization of await this.database.listOrganizationsForOperator()) {
      if (await this.database.findDaemonForOrganization(organization.id, daemonId)) {
        this.daemonOrganizations.set(daemonId, organization.id);
        return this.database.listRecoverableInteractiveSessions(organization.id, daemonId);
      }
    }
    return [];
  }

  private async session(worker: Worker): Promise<SessionRecord | undefined> {
    const { organizationId, sessionId } = worker.scope;
    return (await this.database.findInteractiveSession(organizationId, sessionId))?.session;
  }

  private bodyCutoff(now: Date): Date | null {
    return this.options.bodyCutoff?.(now) ?? null;
  }

  private enqueue(worker: Worker, lane: Lane, run: () => Promise<void>): Promise<void> {
    const next = this.track(
      (worker.lanes[lane] ?? Promise.resolve()).then(run),
      lane,
      worker.scope,
    );
    worker.lanes[lane] = next;
    void next.then(() => {
      if (worker.lanes[lane] === next) delete worker.lanes[lane];
      return undefined;
    });
    return next;
  }

  private track(task: Promise<void>, operation: string, scope: object): Promise<void> {
    const observed = task.catch((error: unknown) => {
      if (error instanceof DaemonResponseLostError) return;
      this.reportFailure(error, operation, scope);
    });
    this.tasks.add(observed);
    void observed.then(() => this.tasks.delete(observed));
    return observed;
  }

  private intake<T>(result: Promise<T>): Promise<T> {
    const completion = result.then(
      () => undefined,
      () => undefined,
    );
    this.tasks.add(completion);
    void completion.then(() => this.tasks.delete(completion));
    return result;
  }

  private reportFailure(error: unknown, operation: string, scope: object): void {
    try {
      this.options.reportFailure(error, "interactive_session." + operation, scope);
    } catch {}
  }

  private publishEvents(worker: Worker): Promise<void> {
    return this.enqueue(worker, "events", async () => {
      const { organizationId, sessionId } = worker.scope;
      while (true) {
        const events = await this.database.listInteractiveSessionEvents(
          organizationId,
          sessionId,
          worker.cursor,
          100,
        );
        for (const event of events) {
          this.options.bus.publish(sessionId, { kind: "hub", event });
          worker.cursor = event.seq;
        }
        if (events.length < 100) return;
      }
    });
  }

  private dispatch(worker: Worker, lane: DispatchLane, recovering = false): Promise<void> {
    return this.enqueue(worker, lane, async () => {
      if (!recovering && worker.timers[lane]?.backoff) return;
      const agents = this.agents(worker.daemonId);
      if (!agents) {
        if (lane === "control") this.scheduleOfflineStop(worker);
        return;
      }
      if (lane === "message") await this.dispatchMessages(worker, agents, recovering);
      else await this.dispatchControls(worker, agents, recovering);
    });
  }

  private scheduleDispatch(
    worker: Worker,
    lane: DispatchLane,
    delay: number,
    backoff = true,
  ): void {
    if (!this.agents(worker.daemonId) || (worker.timers[lane] && !backoff)) return;
    this.clearTimer(worker, lane);
    const timeout = setTimeout(() => {
      delete worker.timers[lane];
      if (lane === "control" && !backoff) worker.heldStop = undefined;
      void this.dispatch(worker, lane);
    }, delay).unref();
    worker.timers[lane] = { timeout, backoff };
  }

  private clearTimer(worker: Worker, lane: DispatchLane): void {
    clearTimeout(worker.timers[lane]?.timeout);
    delete worker.timers[lane];
  }

  private clearTimers(worker: Worker): void {
    clearTimeout(worker.offlineStop);
    worker.offlineStop = undefined;
    this.clearTimer(worker, "message");
    this.clearTimer(worker, "control");
  }

  private scheduleOfflineStop(worker: Worker): void {
    if (!this.available() || this.revoked.has(worker.daemonId) || worker.offlineStop) return;
    worker.offlineStop = setTimeout(() => {
      worker.offlineStop = undefined;
      void this.enqueue(worker, "control", async () => {
        if (!this.available() || this.agents(worker.daemonId)) return;
        const session = await this.session(worker);
        if (session?.state !== "stopping" || session.origin === "linear") return;
        const command = await this.claim(worker, "control");
        if (command?.kind === "stop")
          await this.settle(worker, command, {
            status: "unknown",
            failureCode: "delivery_unconfirmed",
          });
      });
    }, OFFLINE_STOP_GRACE_MS).unref();
  }

  private claim(worker: Worker, lane: "message" | "control", agentIdle = false) {
    const now = this.now();
    return this.database.claimInteractiveSessionCommand({
      ...worker.scope,
      lane,
      owner: this.options.instanceId,
      leaseMs: LEASE_MS,
      agentIdle,
      now,
      bodyCutoff: this.bodyCutoff(now),
    });
  }

  private async settle(
    worker: Worker,
    command: SessionCommandRecord,
    settlement: Settlement,
  ): Promise<boolean> {
    if (this.expired) return false;
    const settled = await this.database.settleInteractiveSessionCommand({
      ...worker.scope,
      ...settlement,
      commandId: command.id,
      generation: command.generation,
      claimOwner: this.options.instanceId,
      attempts: command.attempts,
      now: this.now(),
    });
    if (!settled) {
      this.reportFailure(new Error("Session claim no longer current"), "settle", {
        commandId: command.id,
      });
    }
    await this.publishEvents(worker);
    if (
      settled &&
      command.kind === "replace" &&
      command.attempts >= maxDeliveryAttempts &&
      settlement.status === "unknown"
    ) {
      this.dropWatch(worker);
      this.clearTimers(worker);
      this.workers.delete(worker.scope.sessionId);
    }
    return settled;
  }

  private async dispatchMessages(
    worker: Worker,
    agents: AgentConnection,
    recovering: boolean,
  ): Promise<void> {
    while (this.agents(worker.daemonId) === agents) {
      const current = await this.session(worker);
      if (
        !canDispatchMessage(current) ||
        current.origin === "linear" ||
        (!current.daemonAgentId && current.generation > 1)
      )
        return;

      const command = await this.claim(worker, "message", current.state === "idle");
      await this.publishEvents(worker);
      if (!command) {
        if (recovering) this.scheduleDispatch(worker, "message", LEASE_MS, false);
        return;
      }
      if (!(await this.dispatchMessage(worker, agents, command))) return;
    }
  }

  private async dispatchMessage(
    worker: Worker,
    agents: AgentConnection,
    command: SessionCommandRecord,
  ): Promise<boolean> {
    const session = await this.session(worker);
    if (!session || session.generation !== command.generation) return false;
    if (!canDispatchMessage(session)) {
      await this.retryMessage(worker, command);
      return false;
    }
    const bound = await this.bindMessageAgent(worker, session, agents, command);
    if (!bound || !(await this.watchMessageAgent(worker, bound, agents, command))) return false;
    const ready = await this.session(worker);
    if (!readyToDeliver(ready, command) || this.agents(worker.daemonId) !== agents) {
      await this.retryMessage(worker, command);
      return false;
    }
    const settlement = await this.deliver(agents, ready.daemonAgentId, command);
    if (settlement.status === "unknown") {
      await this.retryMessage(worker, command);
      return false;
    }
    await this.settleDelivery(worker, ready, command, settlement);
    return true;
  }

  private async bindMessageAgent(
    worker: Worker,
    session: SessionRecord,
    agents: AgentConnection,
    command: SessionCommandRecord,
  ): Promise<SessionRecord | undefined> {
    try {
      const bound = await this.ensureAgent(worker, session, agents);
      if (!bound) await this.retryMessage(worker, command);
      return bound;
    } catch (error) {
      await this.failMessageLaunch(worker, command, error);
      return undefined;
    }
  }

  private async failMessageLaunch(
    worker: Worker,
    command: SessionCommandRecord,
    error: unknown,
  ): Promise<void> {
    if (uncertain(error)) {
      await this.retryMessage(worker, command);
      return;
    }
    await this.settle(worker, command, { status: "failed", failureCode: "launch_failed" });
    const latest = await this.session(worker);
    if (latest?.generation === command.generation)
      await this.transition(worker, latest, {
        from: ["starting"],
        to: "failed",
        reason: "launch_failed",
      });
  }

  private async watchMessageAgent(
    worker: Worker,
    bound: SessionRecord,
    agents: AgentConnection,
    command: SessionCommandRecord,
  ): Promise<boolean> {
    try {
      await this.watch(worker, bound, agents);
      return true;
    } catch (error) {
      this.reportFailure(error, "watch", worker.scope);
      await this.retryMessage(worker, command, uncertain(error) ? undefined : "daemon_rejected");
      return false;
    }
  }

  private async settleDelivery(
    worker: Worker,
    ready: SessionRecord,
    command: SessionCommandRecord,
    settlement: Settlement,
  ): Promise<void> {
    const dispatchState = ready.state;
    if (
      settlement.status === "delivered" &&
      (dispatchState === "starting" || dispatchState === "idle")
    ) {
      // Hold the claim until the store records the new turn, so another worker cannot drain the queue.
      await this.enqueue(worker, "observation", async () => {
        await this.transition(worker, ready, { from: [dispatchState], to: "running" });
      });
    }
    await this.settle(worker, command, settlement);
  }
  private async retryMessage(
    worker: Worker,
    command: SessionCommandRecord,
    failureCode?: "daemon_rejected",
  ): Promise<void> {
    const settlement: Settlement = {
      status:
        failureCode === "daemon_rejected" && command.attempts >= maxDeliveryAttempts
          ? "failed"
          : "unknown",
      ...(failureCode ? { failureCode } : {}),
    };
    if (await this.settle(worker, command, settlement)) {
      if (command.attempts < maxDeliveryAttempts)
        this.scheduleDispatch(worker, "message", retryDelay(command));
      else void this.dispatch(worker, "message");
    }
  }

  private async deliver(
    agents: AgentConnection,
    agentId: string,
    command: SessionCommandRecord,
    body = command.body,
  ): Promise<Settlement> {
    if (body === null) return { status: "superseded" };
    try {
      await agents.send(agentId, command.id, body);
      return { status: "delivered" };
    } catch (error) {
      if (uncertain(error)) return { status: "unknown" };
      return {
        status: "failed",
        failureCode:
          error instanceof DaemonAgentError && error.code === "agent_request_key_conflict"
            ? "key_conflict"
            : "daemon_rejected",
      };
    }
  }

  private async ensureAgent(
    worker: Worker,
    session: SessionRecord,
    agents: AgentConnection,
    hooks: EnsureAgentHooks = {},
  ): Promise<SessionRecord | undefined> {
    if (!session.daemonAgentId) {
      const agent = await this.createSessionAgent(agents, session);
      hooks.onCreated?.(agent);
      if (hooks.authorize && !(await hooks.authorize())) return undefined;
      if (this.agents(worker.daemonId) !== agents) return undefined;
      return this.bindCreatedAgent(worker, session, agent);
    }
    return session;
  }
  private async bindCreatedAgent(
    worker: Worker,
    session: SessionRecord,
    agent: AgentSnapshot,
  ): Promise<SessionRecord | undefined> {
    const bound = await this.database.bindInteractiveSessionAgent({
      ...worker.scope,
      generation: session.generation,
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      now: this.now(),
    });
    if (!bound) return undefined;
    await this.publishEvents(worker);
    const latest = await this.session(worker);
    if (!latest || latest.generation !== session.generation || latest.daemonAgentId !== agent.id)
      return undefined;
    return latest;
  }

  private createSessionAgent(agents: AgentConnection, session: SessionRecord) {
    const { launch } = session;
    return agents.create(`isession:${session.id}:${session.generation}`, {
      provider: launch.provider,
      cwd: launch.cwd,
      env: {},
      title: session.title,
      background: false,
      ...(launch.worktree === null ? {} : { worktree: launch.worktree }),
      ...(launch.model === null ? {} : { model: launch.model }),
      ...(launch.mode === null ? {} : { mode: launch.mode }),
      ...(launch.thinkingOptionId === null ? {} : { thinkingOptionId: launch.thinkingOptionId }),
      providerOptions: launch.providerOptions,
    });
  }

  private async dispatchControls(
    worker: Worker,
    agents: AgentConnection,
    recovering: boolean,
  ): Promise<void> {
    let session = await this.session(worker);
    if (!session || session.state === "failed" || session.origin === "linear") return;
    const command = await this.nextControl(worker, session, recovering);
    if (!command) return;
    session = await this.session(worker);
    if (
      !session ||
      session.generation !== command.generation ||
      this.agents(worker.daemonId) !== agents
    )
      return;
    await this.runControl(worker, { agents, session, command }, recovering);
  }

  private async nextControl(
    worker: Worker,
    session: SessionRecord,
    recovering: boolean,
  ): Promise<SessionCommandRecord | undefined> {
    let command = this.releaseStaleStop(worker, session);
    if (!command) {
      command = await this.claim(worker, "control");
      await this.publishEvents(worker);
    }
    if (!command) this.settleIdleControl(worker, recovering);
    return command;
  }

  private releaseStaleStop(
    worker: Worker,
    session: SessionRecord,
  ): SessionCommandRecord | undefined {
    const command = worker.heldStop;
    if (command && (session.state === "closed" || command.generation !== session.generation)) {
      worker.heldStop = undefined;
      return undefined;
    }
    return command;
  }

  private settleIdleControl(worker: Worker, recovering: boolean): void {
    if (worker.closing) {
      this.clearTimers(worker);
      this.workers.delete(worker.scope.sessionId);
    } else if (recovering) this.scheduleDispatch(worker, "control", LEASE_MS, false);
  }

  private async runControl(worker: Worker, job: ControlJob, recovering: boolean): Promise<void> {
    const { agents, session, command } = job;
    switch (command.kind) {
      case "replace":
        await this.dispatchReplacement(worker, agents, session, command);
        break;
      case "close":
        await this.dispatchClose(worker, agents, session, command);
        break;
      case "stop":
        await this.dispatchStop(worker, job, recovering);
        break;
      case "message":
        break;
      default:
        break;
    }
  }
  private async dispatchClose(
    worker: Worker,
    agents: AgentConnection,
    session: SessionRecord,
    command: SessionCommandRecord,
  ): Promise<void> {
    let settlement: Settlement = { status: "done" };
    try {
      if (session.daemonAgentId && session.daemonWorkspaceId) {
        const snapshot = await agents.get(session.daemonAgentId);
        if (snapshot.status === "running" && !isArchived(snapshot))
          await agents.control(session.daemonAgentId, session.daemonWorkspaceId, "interrupt");
      }
    } catch (error) {
      if (!isMissingAgent(error)) settlement = controlFailure(error);
    }
    await this.settle(worker, command, settlement);
    if (settlement.status === "unknown" && command.attempts < maxDeliveryAttempts)
      this.scheduleDispatch(worker, "control", 1_000);
    else {
      this.clearTimers(worker);
      this.workers.delete(session.id);
    }
  }

  private async dispatchStop(worker: Worker, job: ControlJob, recovering: boolean): Promise<void> {
    const { agents, session, command } = job;
    if (session.state === "idle") {
      await this.finishStop(worker, command);
      return;
    }
    if (!isStoppingWithAgent(session)) return;
    if (worker.heldStop && !recovering) return;
    worker.heldStop = command;
    if (!(await this.interruptForStop(worker, agents, session, command))) return;
    if ((await this.session(worker))?.state === "idle") await this.finishStop(worker, command);
    else await this.deferStop(worker, command, { status: "unknown" });
  }

  private async interruptForStop(
    worker: Worker,
    agents: AgentConnection,
    session: StoppingSession,
    command: SessionCommandRecord,
  ): Promise<boolean> {
    try {
      if (command.attempts > 1) {
        await this.inspect(worker, session, agents);
        if ((await this.session(worker))?.state !== "stopping") return false;
      }
      await agents.control(session.daemonAgentId, session.daemonWorkspaceId, "interrupt");
      await this.inspect(worker, session, agents);
      return true;
    } catch (error) {
      await this.recoverStopFailure(worker, session, command, error);
      return false;
    }
  }

  private async recoverStopFailure(
    worker: Worker,
    session: SessionRecord,
    command: SessionCommandRecord,
    error: unknown,
  ): Promise<void> {
    const current = await this.session(worker);
    if (
      current?.generation === session.generation &&
      current.turn === session.turn &&
      current.state === "idle"
    ) {
      await this.finishStop(worker, command);
      return;
    }
    await this.deferStop(worker, command, controlFailure(error));
  }
  private async deferStop(
    worker: Worker,
    command: SessionCommandRecord,
    failure: Settlement,
  ): Promise<void> {
    worker.heldStop = undefined;
    const retry = command.attempts < maxDeliveryAttempts;
    const settlement = retry ? { ...failure, status: "unknown" as const } : failure;
    if (!(await this.settle(worker, command, settlement)) || !retry) return;
    if (this.agents(worker.daemonId)) this.scheduleDispatch(worker, "control", retryDelay(command));
    else this.scheduleOfflineStop(worker);
  }

  private async finishStop(worker: Worker, command: SessionCommandRecord): Promise<void> {
    worker.heldStop = undefined;
    this.clearTimer(worker, "control");
    if (!(await this.settle(worker, command, { status: "done" })))
      void this.dispatch(worker, "control");
    void this.dispatch(worker, "message");
  }

  private async dispatchReplacement(
    worker: Worker,
    agents: AgentConnection,
    session: SessionRecord,
    command: SessionCommandRecord,
  ): Promise<void> {
    let created: AgentSnapshot | undefined;
    try {
      const bound = await this.ensureAgent(worker, session, agents, {
        onCreated: (agent) => {
          created = agent;
        },
      });
      if (!bound) throw new DaemonResponseLostError();
      try {
        await this.watch(worker, bound, agents);
      } catch (error) {
        this.reportFailure(error, "watch", worker.scope);
      }
      if (await this.settle(worker, command, { status: "done" })) {
        await this.transition(worker, bound, { from: ["starting"], to: "idle" });
        void this.dispatch(worker, "message");
      }
    } catch (error) {
      if (uncertain(error)) {
        if (!(await this.settle(worker, command, { status: "unknown" }))) return;
        if (command.attempts < maxDeliveryAttempts)
          this.scheduleDispatch(worker, "control", retryDelay(command));
        else await this.archiveOrphanedReplacement(worker, agents, session, created);
      } else {
        await this.settle(worker, command, { status: "failed", failureCode: "launch_failed" });
        await this.transition(worker, session, {
          from: ["starting"],
          to: "failed",
          reason: "launch_failed",
        });
      }
    }
  }

  private async archiveOrphanedReplacement(
    worker: Worker,
    agents: AgentConnection,
    session: SessionRecord,
    agent: AgentSnapshot | undefined,
  ) {
    try {
      if (!agent)
        throw new DaemonAgentError(
          "Replacement create receipt unavailable",
          "agent_create_receipt_unavailable",
        );
      if (agents.archiveAgent === undefined || this.agents(worker.daemonId) !== agents) return;
      const closed = await this.session(worker);
      if (!isLaunchFailedClose(closed, session)) return;
      if (agent.status === "idle" && !isArchived(agent) && this.agents(worker.daemonId) === agents)
        await agents.archiveAgent(agent.id, 2_000);
    } catch (error) {
      this.reportFailure(error, "archive_orphaned_replacement", worker.scope);
    }
  }

  private async watch(
    worker: Worker,
    session: SessionRecord,
    agents: AgentConnection,
    authorize?: () => Promise<boolean>,
  ): Promise<void> {
    if (!session.daemonAgentId || this.agents(worker.daemonId) !== agents) return;
    const current = worker.watched;
    if (
      current?.agents === agents &&
      current.session.generation === session.generation &&
      current.session.daemonAgentId === session.daemonAgentId
    )
      return current.ready;
    this.dropWatch(worker);
    const watch: Watch = {
      agents,
      session,
      transcript: new LiveSessionTranscript(this.transcript),
    };
    worker.watched = watch;
    watch.ready = agents
      .watch(
        session.daemonAgentId,
        (event) => {
          if (worker.watched !== watch || this.agents(worker.daemonId) !== agents) return;
          this.watchEvent(worker, watch, event);
        },
        authorize,
      )
      .then((unsubscribe) => {
        if (worker.watched === watch && this.agents(worker.daemonId) === agents)
          watch.unsubscribe = unsubscribe;
        else unsubscribe();
        return undefined;
      })
      .catch((error: unknown) => {
        if (worker.watched === watch) this.dropWatch(worker);
        throw error;
      });
    await watch.ready;
  }

  private dropWatch(worker: Worker): void {
    worker.pilotStop?.end(false);
    worker.watched?.pilotTurn?.closeToolSteps();
    worker.watched?.unsubscribe?.();
    worker.watched = undefined;
  }

  private watchLinearPilot(worker: Worker, watch: Watch, event: AgentEvent): void {
    const turn = watch.pilotTurn;
    if (!turn) {
      trackPilotIdle(watch, event);
      return;
    }
    if (event.type !== "agent_stream") return;
    const terminal = turn.accept(event);
    if (!terminal) return;
    const stop = worker.pilotStop;
    if (stop) {
      stop.end(stop.written && turn.turnEnded);
      return;
    }
    void this.enqueue(worker, "message", () =>
      this.finishPilotTerminal(worker, watch, { turn, terminal, event }),
    );
  }

  private async finishPilotTerminal(
    worker: Worker,
    watch: Watch,
    done: PilotTerminal,
  ): Promise<void> {
    const { turn, terminal, event } = done;
    if (!watch.pilotDelivered || worker.watched !== watch || worker.pilotStopRequested) return;
    const session = await this.session(worker);
    if (
      !session ||
      !matchesRunningPilot(session, terminal) ||
      !(await this.authorizeLinearPilot(session, terminal.commandId, watch.agents)) ||
      worker.watched !== watch
    )
      return;
    const current = turn.turnEnded
      ? await this.transition(worker, session, { from: ["running"], to: "idle" })
      : session;
    if (!current) return;
    this.sanitizeTerminalAnswer(terminal, event);
    await this.releasePilotTerminal(worker, watch, current, terminal);
  }

  private sanitizeTerminalAnswer(
    terminal: PilotTerminal["terminal"],
    event: PilotTerminal["event"],
  ): void {
    if (terminal.status !== "completed") return;
    const safe = this.transcript.assistant(terminal.answer.text, {
      seq: terminal.seq,
      at: event.timestamp,
      turnId: terminal.daemonTurnId,
    });
    terminal.answer = {
      text: safe.text,
      truncated: safe.truncated || terminal.answer.truncated,
    };
  }

  private async releasePilotTerminal(
    worker: Worker,
    watch: Watch,
    current: SessionRecord,
    terminal: PilotTerminal["terminal"],
  ): Promise<void> {
    if (
      worker.watched === watch &&
      (await this.authorizeLinearPilot(current, terminal.commandId, watch.agents)) &&
      worker.watched === watch &&
      !worker.pilotStopRequested
    ) {
      this.dropWatch(worker);
      // The Stop job can hold the session lock while it waits for this lane.
      void this.track(
        Promise.resolve().then(() => this.options.linearPilot?.onTerminal(terminal)),
        "linear_pilot_terminal",
        worker.scope,
      );
    }
  }
  private watchEvent(worker: Worker, watch: Watch, event: AgentEvent): void {
    if (event.type === "agent_stream" && event.agentId !== watch.session.daemonAgentId) return;
    if (watch.session.origin === "linear") {
      this.watchLinearPilot(worker, watch, event);
      return;
    }
    if (event.type === "agent_stream" && event.event.type === "timeline") {
      const items = watch.transcript.accept(event);
      if (items.length)
        void this.enqueue(worker, "observation", async () =>
          this.publishTranscript(worker, watch, items),
        );
      return;
    }
    const observed = watch.session;
    const items =
      event.type === "agent_stream" && endsTurn(event.event.type)
        ? watch.transcript.finish(agentTurnId(event))
        : [];
    void this.enqueue(worker, "observation", async () => {
      if (items.length) {
        const persisted = await this.session(worker);
        if (
          persisted?.generation === observed.generation &&
          persisted.daemonAgentId === observed.daemonAgentId &&
          persisted.state !== "closed" &&
          persisted.state !== "failed"
        )
          this.publishTranscript(worker, watch, items);
      }
      await this.observe(worker, watch, event, observed);
    });
  }

  private publishTranscript(worker: Worker, watch: Watch, items: RelayedTranscript[]): void {
    if (worker.watched !== watch || this.agents(worker.daemonId) !== watch.agents) return;
    for (const item of items) {
      this.options.bus.publish(
        worker.scope.sessionId,
        "gap" in item ? { kind: "gap", reason: item.gap } : { kind: "agent", ...item },
      );
    }
  }

  private async observe(
    worker: Worker,
    watch: Watch,
    event: AgentEvent,
    observed: SessionRecord,
  ): Promise<void> {
    if (worker.watched !== watch || this.agents(worker.daemonId) !== watch.agents) return;
    const agentId = event.type === "agent_stream" ? event.agentId : event.agent.id;
    if (agentId !== watch.session.daemonAgentId) return;
    if (event.type !== "agent_stream") {
      if (event.type === "agent_snapshot" || isMissingSnapshot(event.agent))
        await this.observeSnapshot(worker, observed, event.agent);
      return;
    }
    await this.observeStream(worker, watch, event);
  }

  private async observeStream(
    worker: Worker,
    watch: Watch,
    event: Extract<AgentEvent, { type: "agent_stream" }>,
  ): Promise<void> {
    const type = event.event.type;
    const turnId = agentTurnId(event);
    if (type === "turn_started") {
      await this.observeTurnStart(worker, watch, turnId);
      return;
    }
    if (isStaleTurn(watch, turnId)) return;
    await this.observeStreamType(worker, watch, type);
  }

  private async observeStreamType(worker: Worker, watch: Watch, type: string): Promise<void> {
    const current = watch.session;
    if (type === "turn_completed" || type === "turn_failed")
      await this.observeTurnEnd(worker, current, watch.agents);
    else if (type === "turn_canceled") await this.observeIdle(worker, current, true);
    else if (type === "permission_requested")
      await this.transition(worker, current, { from: ["running"], to: "waiting_permission" });
    else if (type === "permission_resolved")
      await this.transition(worker, current, { from: ["waiting_permission"], to: "running" });
  }

  private async observeTurnStart(
    worker: Worker,
    watch: Watch,
    turnId: string | undefined,
  ): Promise<void> {
    if (turnId !== undefined && turnId === watch.turnId) return;
    const previous = watch.session;
    const replacement = isReplacementTurn(watch, turnId);
    const changed = await this.transition(worker, previous, {
      from: replacement ? ["starting", "idle", "running"] : ["starting", "idle"],
      to: "running",
      beginsTurn: replacement,
    });
    if (!changed) adoptRunningSession(watch, previous, await this.session(worker));
    if (turnId !== undefined) {
      watch.turnId = turnId;
      watch.identifiedTurn = watch.session.turn;
    }
  }

  private async observeTurnEnd(
    worker: Worker,
    current: SessionRecord,
    agents: AgentConnection,
  ): Promise<void> {
    if (
      await this.transition(worker, current, {
        from: ["running", "waiting_permission"],
        to: "idle",
      })
    )
      return;
    const stopping = await this.session(worker);
    if (
      stopping?.state === "stopping" &&
      stopping.generation === current.generation &&
      stopping.turn === current.turn &&
      stopping.daemonAgentId === current.daemonAgentId
    )
      await this.inspect(worker, stopping, agents);
  }

  private async inspect(
    worker: Worker,
    session: SessionRecord,
    agents: AgentConnection,
  ): Promise<void> {
    if (!session.daemonAgentId) return;
    let snapshot: AgentSnapshot;
    try {
      snapshot = await agents.get(session.daemonAgentId);
    } catch (error) {
      if (!isMissingAgent(error)) throw error;
      if (this.agents(worker.daemonId) === agents)
        await this.transition(worker, session, {
          from: OPEN_STATES,
          to: "failed",
          reason: "agent_missing",
        });
      return;
    }
    if (this.agents(worker.daemonId) === agents && snapshot.id === session.daemonAgentId)
      await this.observeSnapshot(worker, session, snapshot);
  }

  private async observeSnapshot(
    worker: Worker,
    session: SessionRecord,
    snapshot: AgentSnapshot,
  ): Promise<void> {
    if (isMissingSnapshot(snapshot)) {
      await this.transition(worker, session, {
        from: OPEN_STATES,
        to: "failed",
        reason: "agent_missing",
      });
    } else if (snapshot.status === "idle") {
      await this.observeIdle(worker, session, true);
    } else if (snapshot.status === "running") {
      await this.transition(worker, session, { from: ["starting", "idle"], to: "running" });
    } else if (snapshot.status === "error") {
      await this.transition(worker, session, {
        from: ["running", "waiting_permission"],
        to: "idle",
      });
    }
  }

  private async observeIdle(
    worker: Worker,
    session: SessionRecord,
    stopEvidence: boolean,
  ): Promise<void> {
    if (stopEvidence) {
      const stopped = await this.transition(worker, session, {
        from: ["stopping"],
        to: "idle",
        reason: "stopped_by_person",
      });
      if (stopped) {
        this.clearTimer(worker, "control");
        void this.dispatch(worker, "control");
        return;
      }
    }
    await this.transition(worker, session, { from: ["running", "waiting_permission"], to: "idle" });
  }

  private async transition(
    worker: Worker,
    session: SessionRecord,
    change: StateChange,
  ): Promise<SessionRecord | undefined> {
    if (this.expired) return undefined;
    const { from, to, reason, beginsTurn } = change;
    const next = await this.database.applyInteractiveSessionState({
      ...worker.scope,
      generation: session.generation,
      turn: session.turn,
      agentId: session.daemonAgentId,
      from,
      to,
      now: this.now(),
      ...(reason ? { reason } : {}),
      ...(beginsTurn ? { beginsTurn: true } : {}),
    });
    if (!next) return undefined;
    syncWatchedSession(worker, next);
    await this.publishEvents(worker);
    this.afterTransition(worker, session, next, reason);
    return next;
  }

  private afterTransition(
    worker: Worker,
    session: SessionRecord,
    next: SessionRecord,
    reason: StateChange["reason"],
  ): void {
    if (next.state === "failed") {
      this.dropWatch(worker);
      this.clearTimers(worker);
      this.workers.delete(next.id);
    }
    if (next.state === "idle" && reason !== "stopped_by_person")
      void this.dispatch(worker, "message");
    if (session.state === "waiting_permission" && next.state === "running") {
      void this.dispatch(worker, "message");
    }
  }
}
function canDispatchMessage(session: SessionRecord | undefined): session is SessionRecord {
  return (
    session !== undefined &&
    session.state !== "closed" &&
    session.state !== "failed" &&
    session.state !== "stopping" &&
    session.state !== "waiting_permission"
  );
}

function unconfirmedStop(target?: LinearPilotTarget): LinearPilotStop {
  return {
    status: "unconfirmed",
    ...(target ? { target } : {}),
    message: "Stop requested; I could not confirm it stopped",
  };
}

function controlFailure(error: unknown): Settlement {
  return uncertain(error)
    ? { status: "unknown" }
    : { status: "failed", failureCode: "daemon_rejected" };
}

function isArchived(agent: AgentSnapshot): boolean {
  return agent.archivedAt !== undefined && agent.archivedAt !== null;
}

function isMissingSnapshot(agent: AgentSnapshot): boolean {
  return isArchived(agent) || agent.status === "closed";
}

function isMissingAgent(error: unknown): boolean {
  return (
    error instanceof DaemonAgentError &&
    (error.code === "agent_not_found" ||
      error.message.startsWith("Continuation agent was deleted;"))
  );
}

function uncertain(error: unknown): boolean {
  return (
    error instanceof DaemonResponseLostError ||
    (error instanceof DaemonAgentError && error.code === "agent_request_outcome_unknown")
  );
}

function retryDelay(command: SessionCommandRecord): number {
  return 1_000 * 2 ** (command.attempts - 1);
}

function endsTurn(type: string): boolean {
  return type === "turn_completed" || type === "turn_canceled" || type === "turn_failed";
}

function agentTurnId(event: Extract<AgentEvent, { type: "agent_stream" }>): string | undefined {
  const turnId = event.event["turnId"];
  return typeof turnId === "string" ? turnId : undefined;
}

type StartProfile = NonNullable<Awaited<ReturnType<Database["findSessionProfile"]>>>;
type SessionMessage = Awaited<ReturnType<Database["listInteractiveSessionMessages"]>>[number];
type StoppingSession = SessionRecord & { daemonAgentId: string; daemonWorkspaceId: string };
type PilotTarget = Pick<LinearPilotTarget, "hubTurn" | "generation" | "agentId">;

interface StateChange {
  from: readonly SessionState[];
  to: ObservedSessionStateInput["to"];
  reason?: ObservedSessionStateInput["reason"];
  beginsTurn?: boolean;
}

interface EnsureAgentHooks {
  onCreated?: (agent: AgentSnapshot) => void;
  authorize?: () => Promise<boolean>;
}

interface ControlJob {
  agents: AgentConnection;
  session: SessionRecord;
  command: SessionCommandRecord;
}

interface PilotClaim {
  session: SessionRecord;
  agents: AgentConnection;
  command: SessionCommandRecord;
}

interface PilotExpectation {
  commandId: string;
  fresh: boolean;
}

interface PilotLaunch extends PilotExpectation {
  worker: Worker;
  volatilePrompt: string | undefined;
}

interface PilotStopTurn {
  session: SessionRecord & { daemonWorkspaceId: string };
  watch: Watch;
  turn: LinearPilotTurn;
  target: LinearPilotTarget;
  workspaceId: string;
}

interface PilotTerminal {
  turn: LinearPilotTurn;
  terminal: NonNullable<ReturnType<LinearPilotTurn["accept"]>>;
  event: Extract<AgentEvent, { type: "agent_stream" }>;
}

function checkStartProfile(
  profile: StartProfile | undefined,
  principal: SessionPrincipal,
  input: StartCommand,
  native: LinearPilotStart | undefined,
): { code: RefusalCode } | { profile: StartProfile } {
  if (profile?.status !== "active") return { code: "profile_unavailable" };
  if (profile.version !== input.profileVersion) return { code: "profile_changed" };
  if (native && !ownsPrivateProfile(profile, principal)) return { code: "forbidden" };
  return { profile };
}

function ownsPrivateProfile(profile: StartProfile, principal: SessionPrincipal): boolean {
  return (
    principal.role === "owner" &&
    profile.access === "private" &&
    profile.createdByUserId === principal.userId
  );
}

function canExecute(daemon: DaemonRecord | null | undefined): daemon is DaemonRecord {
  return daemon?.status === "active" && daemon.permissions.includes("hub.execute");
}

function mayRetirePilot(principal: SessionPrincipal, input: LinearPilotRetirement): boolean {
  return (
    principal.role === "owner" &&
    principal.organizationId === input.organizationId &&
    surfaceRevision(input.expectedBindingGeneration)
  );
}

function ownedPilotWorker(worker: Worker | undefined, input: LinearPilotCommand) {
  const owned = worker?.scope.organizationId === input.organizationId;
  return owned && !worker.pilotStopRequested ? worker : undefined;
}

function deliveredPilotTurn(worker: Worker, commandId: string) {
  const watch = worker.watched;
  const target = watch?.pilotTurn?.target;
  if (!watch?.pilotDelivered || !target || target.commandId !== commandId) return undefined;
  return { watch, target };
}

function matchesRunningPilot(session: SessionRecord, target: PilotTarget): boolean {
  return (
    session.state === "running" &&
    session.generation === target.generation &&
    session.turn === target.hubTurn &&
    session.daemonAgentId === target.agentId
  );
}

function pilotTurnUnchanged(worker: Worker, watch: Watch, target: LinearPilotTarget): boolean {
  return (
    worker.watched === watch && watch.pilotTurn?.target === target && !worker.pilotStopRequested
  );
}

function ownsPilotCommand(worker: Worker | undefined, input: LinearPilotCommand): worker is Worker {
  return (
    worker?.scope.organizationId === input.organizationId &&
    worker.pilotCommandId === input.commandId
  );
}

function pilotInputRefusal(worker: Worker): RefusalCode {
  // The pinned daemon can clear a permission that arrived after Hub's check.
  return worker.watched?.pilotTurn?.permissionPending ? "waiting_permission" : "invalid_mode";
}

function isUnstartedPilot(session: SessionRecord): boolean {
  return session.state === "starting" && session.daemonAgentId === null && session.generation === 1;
}

function isPendingFirstMessage(
  initial: SessionMessage | undefined,
  expected: PilotExpectation,
): boolean {
  return (
    initial?.commandId === expected.commandId &&
    initial.status === "pending" &&
    (initial.body === LINEAR_PILOT_FRESH_BODY) === expected.fresh
  );
}

function isExpectedPilotCommand(
  command: SessionCommandRecord,
  expected: PilotExpectation,
): boolean {
  return (
    command.id === expected.commandId &&
    command.attempts === 1 &&
    command.body !== null &&
    (command.body === LINEAR_PILOT_FRESH_BODY) === expected.fresh
  );
}

function pilotStartReady(worker: Worker, watch: Watch): boolean {
  return !worker.pilotStopRequested && worker.watched === watch && Boolean(watch.pilotIdle);
}

function stoppableSession(
  session: SessionRecord | undefined,
  target: LinearPilotTarget,
  input: LinearPilotStopRequest,
): session is SessionRecord & { daemonWorkspaceId: string } {
  return (
    session !== undefined &&
    matchesLinearPilotStop(target, input) &&
    matchesRunningPilot(session, target) &&
    Boolean(session.daemonWorkspaceId)
  );
}

function stopTurnHeld(
  worker: Worker,
  held: Pick<PilotStopTurn, "watch" | "turn" | "target">,
): boolean {
  return worker.watched === held.watch && held.turn.target === held.target;
}

function hasLiveAgent(session: SessionRecord | undefined): session is SessionRecord {
  return (
    Boolean(session?.daemonAgentId) && session?.state !== "closed" && session?.state !== "failed"
  );
}

function readyToDeliver(
  session: SessionRecord | undefined,
  command: SessionCommandRecord,
): session is SessionRecord & { daemonAgentId: string } {
  return (
    canDispatchMessage(session) &&
    Boolean(session.daemonAgentId) &&
    session.generation === command.generation
  );
}

function isStoppingWithAgent(session: SessionRecord): session is StoppingSession {
  return (
    session.state === "stopping" &&
    Boolean(session.daemonAgentId) &&
    Boolean(session.daemonWorkspaceId)
  );
}

function isLaunchFailedClose(closed: SessionRecord | undefined, session: SessionRecord): boolean {
  return (
    closed?.state === "closed" &&
    closed.generation === session.generation &&
    closed.stateReason === "launch_failed" &&
    closed.daemonAgentId === null
  );
}

function trackPilotIdle(watch: Watch, event: AgentEvent): void {
  if (event.type === "agent_snapshot" && event.agent.id === watch.session.daemonAgentId) {
    watch.pilotIdle =
      watch.pilotIdle !== false && event.agent.status === "idle" && !isMissingSnapshot(event.agent);
  } else if (
    event.type === "agent_stream" ||
    (event.agent.id === watch.session.daemonAgentId && event.agent.status !== "idle")
  ) {
    watch.pilotIdle = false;
  }
}

function isStaleTurn(watch: Watch, turnId: string | undefined): boolean {
  return (
    turnId !== undefined &&
    watch.turnId !== undefined &&
    (turnId !== watch.turnId || watch.identifiedTurn !== watch.session.turn)
  );
}

function isReplacementTurn(watch: Watch, turnId: string | undefined): boolean {
  return (
    turnId !== undefined &&
    watch.turnId !== undefined &&
    watch.identifiedTurn === watch.session.turn
  );
}

function adoptRunningSession(
  watch: Watch,
  previous: SessionRecord,
  current: SessionRecord | undefined,
): void {
  if (
    current?.generation === previous.generation &&
    current.daemonAgentId === previous.daemonAgentId &&
    current.state === "running"
  )
    watch.session = current;
}

function syncWatchedSession(worker: Worker, next: SessionRecord): void {
  if (
    worker.watched?.session.generation === next.generation &&
    worker.watched.session.daemonAgentId === next.daemonAgentId
  )
    worker.watched.session = next;
}
