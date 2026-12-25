import { z } from "zod";
import type { discordHttp } from "./discord-http.js";
import { discordId, type IntegrationToolGrant } from "./grants.js";
import { IntegrationHttpError, IntegrationToolError, requireChannel } from "./http.js";

export const Channel = z.object({
  id: discordId,
  guild_id: discordId.optional(),
  parent_id: discordId.nullish(),
  name: z.string(),
  type: z.number(),
  thread_metadata: z.object({ archived: z.boolean() }).optional(),
});
export type Channel = z.infer<typeof Channel>;

export const Message = z.looseObject({
  id: discordId,
  channel_id: discordId,
  timestamp: z.string(),
  flags: z.number().optional(),
});
export type Message = z.infer<typeof Message>;
export const Messages = z.array(Message);
export const Threads = z.object({ threads: z.array(Channel), has_more: z.boolean().optional() });
const TEXT = 0;
const ANNOUNCEMENT = 5;
const PRIVATE_THREAD = 12;
const FORUM = 15;
const MEDIA = 16;
const HAS_THREAD = 1 << 5;
const ARCHIVED_THREADS_PER_CHANNEL = 10;
export async function ignoreHttpStatus<T>(
  operation: Promise<T>,
  ...statuses: number[]
): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof IntegrationHttpError && statuses.includes(error.status)) return undefined;
    throw error;
  }
}

export function hasThread(message: Message) {
  return ((message.flags ?? 0) & HAS_THREAD) !== 0;
}

export function isThread(channel: Channel) {
  return [10, 11, PRIVATE_THREAD].includes(channel.type);
}

export function isForum(channel: Channel) {
  return channel.type === FORUM || channel.type === MEDIA;
}

export function isText(channel: Channel) {
  return channel.type === TEXT || channel.type === ANNOUNCEMENT;
}

/**
 * Discord as one execution may see it: every channel, thread and message is checked to belong to
 * the granted server and to a granted channel before it is returned.
 */
export class DiscordScope {
  constructor(
    readonly api: ReturnType<typeof discordHttp>,
    readonly guild: string,
    readonly grant: IntegrationToolGrant,
  ) {}

  messageUrl(channel: string, message: string): string {
    return `https://discord.com/channels/${this.guild}/${channel}/${message}`;
  }

  describe = (message: Message) => ({
    ...message,
    url: this.messageUrl(message.channel_id, message.id),
  });

  async channel(id: string): Promise<Channel> {
    const channel = await this.api(`/channels/${id}`, Channel);
    if (channel.id !== id || channel.guild_id !== this.guild) {
      throw new IntegrationToolError(
        "The channel or thread is outside the granted Discord server.",
      );
    }
    return channel;
  }

  baseChannel = async (id: string): Promise<Channel> => {
    requireChannel(this.grant, id);
    const channel = await this.channel(id);
    if (!isText(channel) && !isForum(channel)) {
      throw new IntegrationToolError("Grant Discord text channels or forums by their channel IDs.");
    }
    return channel;
  };

  async scopedChannel(id: string): Promise<{ channel: Channel; parent: Channel }> {
    if (this.grant.channels.includes(id)) {
      const channel = await this.baseChannel(id);
      return { channel, parent: channel };
    }
    const channel = await this.channel(id);
    if (!isThread(channel) || !channel.parent_id) {
      throw new IntegrationToolError("The channel or thread is outside this execution's grant.");
    }
    return { channel, parent: await this.baseChannel(channel.parent_id) };
  }

  async message(channel: string, id: string): Promise<Message> {
    const message = await this.api(`/channels/${channel}/messages/${id}`, Message);
    if (message.channel_id !== channel || message.id !== id) {
      throw new IntegrationToolError("Discord returned a message outside the requested channel.");
    }
    return message;
  }

  async history(channel: string, limit: number, before?: string): Promise<Message[]> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (before !== undefined) params.set("before", before);
    const messages = await this.api(`/channels/${channel}/messages?${params}`, Messages);
    if (messages.some((message) => message.channel_id !== channel)) {
      throw new IntegrationToolError("Discord returned messages outside the requested channel.");
    }
    return messages;
  }

  async activeThreads(): Promise<Channel[]> {
    return (await this.api(`/guilds/${this.guild}/threads/active`, Threads)).threads;
  }

  belongsTo(thread: Channel, parent: Channel): boolean {
    return (
      isThread(thread) &&
      thread.parent_id === parent.id &&
      (thread.guild_id === undefined || thread.guild_id === this.guild)
    );
  }

  async recentThreads(parent: Channel, active: Channel[]) {
    const publicThreads = await this.api(
      `/channels/${parent.id}/threads/archived/public?limit=${ARCHIVED_THREADS_PER_CHANNEL}`,
      Threads,
    );
    const privateThreads = await this.privateArchivedThreads(parent);
    const threads = [...active, ...publicThreads.threads, ...privateThreads.threads].filter(
      (thread) => this.belongsTo(thread, parent),
    );
    return {
      threads: [...new Map(threads.map((thread) => [thread.id, thread])).values()],
      moreArchivedThreads: Boolean(publicThreads.has_more || privateThreads.has_more),
    };
  }

  private async privateArchivedThreads(parent: Channel): Promise<z.infer<typeof Threads>> {
    const none = { threads: [], has_more: false };
    if (parent.type !== TEXT) return none;
    const listed = await ignoreHttpStatus(
      this.api(
        `/channels/${parent.id}/users/@me/threads/archived/private?limit=${ARCHIVED_THREADS_PER_CHANNEL}`,
        Threads,
      ),
      403,
      404,
    );
    return listed ?? none;
  }

  async threadOnMessage(parent: Channel, message: Message): Promise<Channel | undefined> {
    if (!hasThread(message)) return undefined;
    const thread = await this.channel(message.id);
    if (!this.belongsTo(thread, parent))
      throw new IntegrationToolError("The message thread is outside the requested channel.");
    return thread;
  }

  /** The post a forum holds under `id`. */
  async forumPost(forum: Channel, id: string): Promise<Channel> {
    const thread = await this.channel(id);
    if (!this.belongsTo(thread, forum))
      throw new IntegrationToolError("The post is outside the requested forum.");
    return thread;
  }

  async readThread(channel: Channel, parent: Channel, limit: number, before?: string) {
    const starter = await ignoreHttpStatus(
      this.message(isForum(parent) ? channel.id : parent.id, channel.id),
      404,
    );
    const page = await this.history(channel.id, limit, before);
    const messages = page
      .filter((message) => message.id !== starter?.id)
      .toReversed()
      .map(this.describe);
    const nextBefore = page.length === limit ? page.at(-1)?.id : undefined;
    return {
      channel,
      parent,
      starter: starter ? this.describe(starter) : null,
      messages,
      nextBefore: nextBefore ?? null,
    };
  }
}
