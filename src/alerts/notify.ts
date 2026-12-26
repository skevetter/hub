import type { SendAlert } from "./send.js";
import type { AlertStore } from "./store.js";

/** Discord refuses a message over 2,000 characters. */
const MAX_NOTIFICATION_LENGTH = 1_900;
const CUT_MARKER = "… (cut)";

export const NO_NOTIFY_DESTINATION =
  "no alert destination is set for this trigger. Choose one under Settings, Alerts.";

export interface RunNotification {
  organizationId: string;
  projectId: string;
  runId: string;
  triggerName: string;
  text: string;
}

/** Sends a notify step's message where the trigger's alerts go. Throws when it was not sent. */
export type NotifyRun = (notification: RunNotification) => Promise<void>;

export function createRunNotifier(input: {
  store: Pick<AlertStore, "readProjectDestination">;
  send: SendAlert;
}): NotifyRun {
  return async ({ organizationId, projectId, runId, triggerName, text }) => {
    const target = await input.store.readProjectDestination(organizationId, projectId);
    if (target === undefined) throw new Error(NO_NOTIFY_DESTINATION);
    await input.send({
      organizationId,
      destination: target.destination,
      subject: {
        kind: "notify",
        subjectId: runId,
        name: triggerName,
        organizationSlug: target.organizationSlug,
        organizationName: target.organizationName,
      },
      message: { text: cutNotification(text), url: undefined },
    });
  };
}

export function cutNotification(text: string): string {
  if (text.length <= MAX_NOTIFICATION_LENGTH) return text;
  return `${text.slice(0, MAX_NOTIFICATION_LENGTH - CUT_MARKER.length)}${CUT_MARKER}`;
}
