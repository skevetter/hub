import { classifyFailure, UpstreamFailure } from "../failures/index.js";
import type { ProviderRegistration } from "../providers/registration.js";
import { createRequestSender, type SendRequest } from "../workflows/http-request.js";
import type { AlertDestination } from "./destination.js";
import type { AlertMessage, AlertSubject } from "./message.js";

const SEND_TIMEOUT_MS = 15_000;

/** A notify step's message, which the trigger's author wrote. */
interface NotifySubject {
  kind: "notify";
  /** The run. */
  subjectId: string;
  name: string;
  organizationSlug: string;
  organizationName: string;
}

export interface Alert {
  organizationId: string;
  destination: AlertDestination;
  subject: AlertSubject | NotifySubject | { kind: "test"; organizationName: string };
  message: AlertMessage;
}

export type SendAlert = (alert: Alert) => Promise<void>;

export function createAlertSender(input: {
  registrations: readonly ProviderRegistration[];
  sendRequest?: SendRequest;
  timeoutMs?: number;
}): SendAlert {
  const sendRequest = input.sendRequest ?? createRequestSender();
  const timeoutMs = input.timeoutMs ?? SEND_TIMEOUT_MS;

  return async (alert) => {
    const { destination, message } = alert;
    if (destination.type === "webhook") {
      await postWebhook(sendRequest, destination.url, alert, timeoutMs);
      return;
    }
    const sender = input.registrations.find(
      (registration) => registration.connection.name === destination.type,
    )?.alertSender;
    if (sender === undefined) {
      throw new UpstreamFailure(`${destination.type} is not set up on this Hub`, "validation");
    }
    await within(
      sender.send({
        organizationId: alert.organizationId,
        connectionId: destination.connectionId,
        channelId: destination.channelId,
        text: message.url === undefined ? message.text : `${message.text}\n${message.url}`,
      }),
      timeoutMs,
    );
  };
}

/** `text` suits Slack incoming webhooks and `content` Discord ones; the rest is for anything else. */
async function postWebhook(
  sendRequest: SendRequest,
  url: string,
  { subject, message }: Alert,
  timeoutMs: number,
): Promise<void> {
  const text = message.url === undefined ? message.text : `${message.text}\n${message.url}`;
  const target = new URL(url);
  const response = await sendRequest({
    method: "POST",
    url: target,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: webhookText(target, text),
      content: text,
      allowed_mentions: { parse: [] },
      event: subject.kind,
      ...("subjectId" in subject ? { id: subject.subjectId, name: subject.name } : {}),
      ...(subject.kind === "daily_summary" ? { kind: subject.kind, ...subject.summary } : {}),
      ...(message.url === undefined ? {} : { url: message.url }),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status >= 200 && response.status < 300) return;
  // A redirect is not followed, so it means the address is wrong.
  const kind = response.status < 400 ? "validation" : classifyFailure({ status: response.status });
  throw new UpstreamFailure(`The webhook answered HTTP ${String(response.status)}`, kind);
}

function webhookText(target: URL, text: string): string {
  if (target.hostname !== "api.telegram.org") return escapeSlack(text);
  if (target.searchParams.get("parse_mode")?.toLowerCase() === "html") return escapeSlack(text);
  return text;
}

/** Slack reads `<...>` as a mention or link, and a trigger name is not one. */
export function escapeSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function within(work: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new UpstreamFailure("The alert was not sent in time", "timeout")),
      timeoutMs,
    );
  });
  try {
    await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}
