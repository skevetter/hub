import { randomBytes } from "node:crypto";
import type { z } from "zod";
import { resolveDiscordMessageThread } from "../discord/message-thread.js";
import type { discordLatest, discordPost, discordRead } from "./contracts.js";
import {
  hasThread,
  ignoreHttpStatus,
  isForum,
  isText,
  isThread,
  Channel,
  Message,
  type DiscordScope,
} from "./discord-scope.js";
import { discordId } from "./grants.js";
import { IntegrationToolError, requireChannel } from "./http.js";

const MESSAGE_URL =
  /^https:\/\/(?:(?:ptb|canary|www)\.)?discord\.com\/channels\/([0-9]+)\/([0-9]+)(?:\/([0-9]+))?\/?$/u;

function targetIds(guild: string, target: string, message?: string) {
  if (discordId.safeParse(target).success) return { channel: target, message };
  const [, server, channel, linked] = MESSAGE_URL.exec(target) ?? [];
  if (server !== guild || !discordId.safeParse(channel).success || !agrees(linked, message)) {
    throw new IntegrationToolError("Use a Discord target within the granted server.");
  }
  return { channel: discordId.parse(channel), message: linked ?? message };
}

/** A message named in the URL must be an ID, and the same one as any passed beside it. */
function agrees(linked: string | undefined, message: string | undefined): boolean {
  if (linked === undefined) return true;
  return discordId.safeParse(linked).success && (message === undefined || linked === message);
}

export async function readDiscord(
  scope: DiscordScope,
  { target, message, limit = 100, before }: z.infer<typeof discordRead>,
) {
  const ids = targetIds(scope.guild, target, message);
  const { channel, parent } = await scope.scopedChannel(ids.channel);
  const page = { messageId: ids.message, limit, before };
  if (isForum(channel)) return readForum(scope, channel, page);
  if (isThread(channel)) {
    const exact = await optionalMessage(scope, channel.id, ids.message);
    return {
      ...(await scope.readThread(channel, parent, limit, before)),
      message: exact && scope.describe(exact),
    };
  }
  return readTextChannel(scope, channel, page);
}

interface Page {
  messageId: string | undefined;
  limit: number;
  before: string | undefined;
}

async function optionalMessage(scope: DiscordScope, channel: string, id: string | undefined) {
  return id === undefined ? undefined : scope.message(channel, id);
}

async function readForum(scope: DiscordScope, forum: Channel, page: Page) {
  if (page.messageId === undefined) {
    return {
      channel: forum,
      ...(await scope.recentThreads(forum, await scope.activeThreads())),
    };
  }
  const post = await scope.forumPost(forum, page.messageId);
  return scope.readThread(post, forum, page.limit, page.before);
}

async function readTextChannel(scope: DiscordScope, channel: Channel, page: Page) {
  const { limit, before } = page;
  const exact = await optionalMessage(scope, channel.id, page.messageId);
  if (exact) {
    const thread = await scope.threadOnMessage(channel, exact);
    return {
      channel,
      message: scope.describe(exact),
      thread: thread && (await scope.readThread(thread, channel, limit, before)),
    };
  }
  const messages = await scope.history(channel.id, limit, before);
  return {
    channel,
    messages: messages.map(scope.describe),
    nextBefore: messages.length === limit ? messages.at(-1)?.id : null,
  };
}

interface Scan {
  messages: Message[];
  scannedChannels: string[];
  unavailableChannels: string[];
  moreArchivedThreads: boolean;
  skippedThreads: number;
}

async function scanChannel(
  scope: DiscordScope,
  id: string,
  { active, limit, scan }: { active: Channel[]; limit: number; scan: Scan },
) {
  const parent = await scope.baseChannel(id);
  if (isText(parent)) scan.messages.push(...(await scope.history(parent.id, limit)));
  const recent = await scope.recentThreads(parent, active);
  scan.moreArchivedThreads ||= recent.moreArchivedThreads;
  for (const thread of recent.threads) {
    const page = await ignoreHttpStatus(scope.history(thread.id, limit), 403, 404);
    if (page === undefined) scan.skippedThreads++;
    else scan.messages.push(...page);
  }
  return id;
}

export async function latestDiscord(
  scope: DiscordScope,
  { channel, limit = 20 }: z.infer<typeof discordLatest>,
  deadline: AbortSignal,
) {
  if (channel !== undefined) requireChannel(scope.grant, channel);
  const scan: Scan = {
    messages: [],
    scannedChannels: [],
    unavailableChannels: [],
    moreArchivedThreads: false,
    skippedThreads: 0,
  };
  try {
    const active = await scope.activeThreads();
    for (const id of channel === undefined ? scope.grant.channels : [channel]) {
      const scanned = await ignoreHttpStatus(
        scanChannel(scope, id, { active, limit, scan }),
        403,
        404,
      );
      if (scanned === undefined) scan.unavailableChannels.push(id);
      else scan.scannedChannels.push(scanned);
    }
  } catch (error) {
    if (!deadline.aborted) throw error;
  }
  const newest = scan.messages.toSorted((a, b) => Number(BigInt(b.id) - BigInt(a.id)));
  return {
    ...scan,
    messages: newest.slice(0, limit).map(scope.describe),
    timedOut: deadline.aborted,
  };
}

/** Where a post goes: the channel itself, a forum's post, or the thread on a channel message. */
async function destinationFor(
  scope: DiscordScope,
  channel: Channel,
  { messageId, threadName }: { messageId: string | undefined; threadName: string | undefined },
): Promise<Channel> {
  if (isForum(channel)) {
    if (messageId === undefined) throw new IntegrationToolError("Choose a post within this forum.");
    return scope.forumPost(channel, messageId);
  }
  if (messageId === undefined) return channel;
  const exact = await scope.message(channel.id, messageId);
  if (!isText(channel)) return channel;
  const thread = await resolveDiscordMessageThread({
    hasThread: hasThread(exact),
    readThread: () => scope.channel(exact.id),
    createThread: () =>
      scope.api(`/channels/${channel.id}/messages/${exact.id}/threads`, Channel, {
        name: threadName ?? `Reply to ${exact.id}`,
      }),
  });
  if (thread.id !== exact.id || !scope.belongsTo(thread, channel)) {
    throw new IntegrationToolError("The message thread is outside the requested channel.");
  }
  return thread;
}

/** Inside a thread, naming a message replies to it. */
function replyReference(channel: Channel, messageId: string | undefined) {
  if (!isThread(channel) || messageId === undefined) return {};
  return {
    message_reference: {
      message_id: messageId,
      channel_id: channel.id,
      fail_if_not_exists: true,
    },
  };
}

export async function postDiscord(
  scope: DiscordScope,
  { target, message, content, threadName }: z.infer<typeof discordPost>,
) {
  const ids = targetIds(scope.guild, target, message);
  const { channel } = await scope.scopedChannel(ids.channel);
  const destination = await destinationFor(scope, channel, {
    messageId: ids.message,
    threadName,
  });
  const posted = await scope.api(`/channels/${destination.id}/messages`, Message, {
    content,
    nonce: randomBytes(12).toString("hex"),
    enforce_nonce: true,
    allowed_mentions: { parse: [], replied_user: false },
    ...replyReference(channel, ids.message),
  });
  if (posted.channel_id !== destination.id)
    throw new IntegrationToolError("Discord did not confirm the destination.");
  // Discord's send response can include the referenced message, which requires read access.
  return {
    channelId: destination.id,
    messageId: posted.id,
    url: scope.messageUrl(destination.id, posted.id),
  };
}
