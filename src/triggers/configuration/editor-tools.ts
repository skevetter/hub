import { isMap, type Document } from "yaml";
import {
  integrationProviders,
  IntegrationToolGrantsSchema,
  type IntegrationAction,
  type IntegrationProvider,
  type IntegrationToolGrants,
} from "../../integration-tools/grants.js";
import { commaSeparated } from "./editor-text.js";
import {
  deleteIfPresent,
  sameValue,
  setIfChanged,
  setOptional,
  type YamlPath,
} from "./editor-yaml.js";

export interface ToolGrantFormValue {
  /** Empty grants nothing, whatever the other fields hold. */
  connection: string;
  channels: string;
  actions: IntegrationAction[];
}

export type StepToolsFormValue = Partial<Record<IntegrationProvider, ToolGrantFormValue>>;

export type ToolErrorField = `tools.${IntegrationProvider}.${keyof ToolGrantFormValue}`;

export const EMPTY_TOOL_GRANT: ToolGrantFormValue = { connection: "", channels: "", actions: [] };

export function projectTools(tools: IntegrationToolGrants | undefined): StepToolsFormValue {
  const projected: StepToolsFormValue = {};
  for (const provider of integrationProviders) {
    const grant = tools?.[provider];
    if (grant === undefined) continue;
    projected[provider] = {
      connection: grant.connection,
      channels: grant.channels.join(", "),
      actions: [...grant.actions],
    };
  }
  return projected;
}

function authoredGrant(grant: ToolGrantFormValue | undefined) {
  if (grant === undefined || grant.connection.trim() === "") return undefined;
  return {
    connection: grant.connection.trim(),
    actions: grant.actions,
    channels: commaSeparated(grant.channels),
  };
}

export function toolsDocument(tools: StepToolsFormValue): Record<string, unknown> | undefined {
  const entries = integrationProviders.flatMap((provider) => {
    const grant = authoredGrant(tools[provider]);
    return grant === undefined ? [] : [[provider, grant] as const];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

const CHANNEL_HELP: Record<IntegrationProvider, string> = {
  slack: "Enter Slack channel IDs, such as C01234567, separated by commas.",
  discord: "Enter Discord channel IDs, separated by commas.",
};

export function toolErrors(tools: StepToolsFormValue): Partial<Record<ToolErrorField, string>> {
  const authored = toolsDocument(tools);
  if (authored === undefined) return {};
  const parsed = IntegrationToolGrantsSchema.safeParse(authored);
  if (parsed.success) return {};
  const errors: Partial<Record<ToolErrorField, string>> = {};
  for (const { path, message } of parsed.error.issues) {
    const provider = integrationProviders.find((candidate) => candidate === path[0]);
    if (provider === undefined) continue;
    if (path[1] === "actions") errors[`tools.${provider}.actions`] = "Select at least one action.";
    else if (path[1] === "channels") {
      errors[`tools.${provider}.channels`] = CHANNEL_HELP[provider];
    } else errors[`tools.${provider}.connection`] = message;
  }
  return errors;
}

/** Writes each grant that changed, leaving an untouched one, and its comments, as it was. */
export function patchTools(
  document: Document,
  base: YamlPath,
  previous: StepToolsFormValue,
  next: StepToolsFormValue,
): void {
  if (sameValue(toolsDocument(previous), toolsDocument(next))) return;
  const path = [...base, "tools"];
  const tools = toolsDocument(next);
  if (tools === undefined) {
    deleteIfPresent(document, path);
    return;
  }
  if (!isMap(document.getIn(path, true))) {
    setIfChanged(document, path, tools);
    return;
  }
  for (const provider of integrationProviders) {
    patchGrant(document, [...path, provider], authoredGrant(next[provider]));
  }
}

function patchGrant(
  document: Document,
  path: YamlPath,
  grant: ReturnType<typeof authoredGrant>,
): void {
  if (grant === undefined || !isMap(document.getIn(path, true))) {
    setOptional(document, path, grant);
    return;
  }
  setIfChanged(document, [...path, "connection"], grant.connection);
  setIfChanged(document, [...path, "actions"], grant.actions);
  setIfChanged(document, [...path, "channels"], grant.channels);
}
