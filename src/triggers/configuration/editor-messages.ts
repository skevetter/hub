import { isAlias, type Document } from "yaml";
import type { TriggerDocument } from "./schema.js";
import { setOptional } from "./editor-yaml.js";

interface MessageFlags {
  progressMessage?: boolean;
  replyMessage?: boolean;
  sharedFields?: readonly string[];
}

/** The two switches for what Hub posts back, which the form writes as top level flags. */
export function messageFormFields(trigger: TriggerDocument) {
  return {
    ...(trigger.progress_message === undefined
      ? {}
      : { progressMessage: trigger.progress_message }),
    ...(trigger.reply_message === undefined ? {} : { replyMessage: trigger.reply_message }),
  };
}

export function patchMessageFlags(document: Document, previous: MessageFlags, value: MessageFlags) {
  for (const [field, key] of [
    ["progressMessage", "progress_message"],
    ["replyMessage", "reply_message"],
  ] as const) {
    const path = [key];
    const linked =
      previous.sharedFields?.includes(field) === true || isAlias(document.getIn(path, true));
    if (!linked || previous[field] !== value[field])
      setOptional(document, path, value[field] === true ? true : undefined);
  }
}
