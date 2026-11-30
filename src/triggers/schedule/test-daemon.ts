import type { AgentConnection, AgentSnapshot } from "../../daemons/agents/index.js";
import type {
  DaemonConnection,
  DaemonConnections,
  DaemonCreateAgentOptions,
} from "../../daemons/protocol.js";
import type { HubProviderSnapshot } from "../../hub/protocol.js";

/** A daemon port fake: Hub exercises its actual session and execution lifecycle. */
export class ScheduleTestDaemon implements DaemonConnection {
  readonly launches: DaemonCreateAgentOptions[] = [];
  readonly prompts: string[] = [];
  private readonly agent: AgentSnapshot = {
    id: "schedule-agent",
    workspaceId: "schedule-workspace",
    status: "running",
  };
  readonly agents: AgentConnection = {
    create: async (_key, options) => {
      this.launches.push(options);
      return this.agent;
    },
    get: async () => this.agent,
    send: async (_id, _messageId, text) => {
      this.prompts.push(text);
    },
    restore: async () => true,
    control: async () => {},
    watch: async () => () => {},
  };
  async getProviderSnapshot(): Promise<HubProviderSnapshot> {
    throw new Error("Provider catalog is not used by this test daemon.");
  }
  async refreshProviderSnapshot() {}
  async validateAgentConfiguration(): Promise<{ valid: true }> {
    return { valid: true };
  }
}

export function scheduleTestDaemonConnections(
  daemonId: string,
  getConnection: () => DaemonConnection | undefined,
): DaemonConnections {
  return {
    connection: (id) => (id === daemonId ? getConnection() : undefined),
    dispatchableDaemonIds: () => (getConnection() === undefined ? [] : [daemonId]),
  };
}
