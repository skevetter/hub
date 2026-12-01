import type { SlackConnectionRecord } from "../../db/types.js";

export type SlackMethod = "conversations.list" | "team.info";
interface Entry {
  active: number;
  until: number;
}
const CAPACITY = 100;

export class SlackPickerCooldown {
  private readonly entries = new Map<SlackMethod, Map<string, Entry>>();
  constructor(private readonly now: () => number) {}

  acquire(
    connection: SlackConnectionRecord,
    method: SlackMethod,
  ): { wait: (delay: number) => void; release: () => void } | undefined {
    const key = JSON.stringify([connection.providerApplicationId, connection.teamId]);
    const entries = this.entries.get(method) ?? new Map<string, Entry>();
    this.entries.set(method, entries);
    this.prune(entries);
    const legacy = entries.get(JSON.stringify([null, connection.teamId]));
    if (legacy && legacy.until > this.now()) return undefined;
    let entry = entries.get(key);
    if (entry && entry.until > this.now()) return undefined;
    if (!entry) {
      if (entries.size >= CAPACITY) return undefined;
      entry = { active: 0, until: 0 };
      entries.set(key, entry);
    }
    entry.active++;
    const current = entry;
    return {
      wait: (delay) => {
        current.until = Math.max(current.until, this.now() + delay);
      },
      release: () => {
        current.active--;
        if (current.active === 0 && current.until <= this.now()) entries.delete(key);
      },
    };
  }
  private prune(entries: Map<string, Entry>): void {
    for (const [key, entry] of entries) {
      if (entry.active === 0 && entry.until <= this.now()) entries.delete(key);
    }
  }
}
