import { isScalar, isSeq, parseDocument, visit } from "yaml";
import { writeKeepingSpacing } from "./yaml-spacing.js";

/**
 * Templates that are a whole trigger document: several steps, or an agent given a sandbox. The text
 * holds `{{NAME}}` placeholders, always inside a quoted or block scalar, which are filled in value by
 * value so that what a reader types can never change the document's shape.
 */
export interface WorkflowTemplate {
  id: string;
  title: string;
  description: string;
  /** Everything the reader has to have in place. Hub checks none of it for them. */
  needs: readonly string[];
  yaml: string;
  worktreeYaml?: string;
}

export type TemplateCheckout = "dedicated" | "worktree";

export interface TemplateField {
  label: string;
  description: string;
  /** A shape the browser and `fillWorkflowTemplate` both refuse anything outside of. */
  pattern?: string;
  /** What the field starts with. The reader can change it. */
  default?: string;
}

export const TEMPLATE_FIELDS = {
  DAEMON: { label: "Daemon", description: "The daemon the agent runs on." },
  CWD: {
    label: "Working directory",
    description: "A checkout on the daemon host that only this trigger uses.",
    pattern: "(~/|/)\\S+",
  },
  REPOSITORY: {
    label: "Repository",
    description: "owner/name",
    pattern: "[A-Za-z0-9](?:[A-Za-z0-9\\-]*)/[A-Za-z0-9_.\\-]+",
  },
  BASE_BRANCH: {
    label: "Base branch",
    description: "Where work starts and what a pull request targets.",
    pattern: "[A-Za-z0-9_][A-Za-z0-9_.\\/\\-]*",
  },
  INSTALL_COMMAND: {
    label: "Install command",
    description:
      "Run on the daemon host before the agent, such as npm ci. Type true if there is nothing to install.",
  },
  CONNECTION: {
    label: "GitHub connection",
    description: "The connection's slug, from Connections.",
    pattern: "[a-z0-9]+(?:-[a-z0-9]+)*",
  },
  SLACK_CONNECTION: {
    label: "Slack connection",
    description: "The connection's slug, from Connections.",
    pattern: "[a-z0-9]+(?:-[a-z0-9]+)*",
  },
  CHANNEL: {
    label: "Slack channel ID",
    description: "Such as C0123456789, not the channel's name.",
    pattern: "[A-Z0-9]+",
  },
  FROM_USERS: {
    label: "Who may start it",
    description: "GitHub logins, separated by commas. Nobody else's events start a run.",
    pattern: "[A-Za-z0-9\\-]+(\\[bot\\])?([ ,]+[A-Za-z0-9\\-]+(\\[bot\\])?)*",
  },
  UPDATE_BOT: {
    label: "Update bot",
    description: "The login that opens the updates, such as renovate[bot] or dependabot[bot].",
    pattern: "[A-Za-z0-9\\-]+(\\[bot\\])?",
    default: "renovate[bot]",
  },
  ACTORS: {
    label: "Who may run it",
    description: "Your account emails in lowercase, separated by commas.",
    pattern: "[a-z0-9._%+@\\-]+([ ,]+[a-z0-9._%+@\\-]+)*",
  },
  SERVICE_HOST: {
    label: "Service host",
    description: "The host name the agent may check, such as status.example.com.",
    pattern: "[A-Za-z0-9](?:[A-Za-z0-9.\\-]*[A-Za-z0-9])?",
  },
  SENTRY_ORG: {
    label: "Sentry organization",
    description: "The slug in your Sentry URL.",
    pattern: "[a-z0-9][a-z0-9_\\-]*",
  },
} satisfies Record<string, TemplateField>;

export type TemplateFieldName = keyof typeof TEMPLATE_FIELDS;

export type TemplateValues = Partial<Record<TemplateFieldName | "TIMEZONE", string>>;

function isFieldName(name: string): name is TemplateFieldName {
  return Object.hasOwn(TEMPLATE_FIELDS, name);
}

/** The placeholders that stand for a list. */
const LISTS = ["FROM_USERS", "ACTORS"] as const;

const PLACEHOLDER = /\{\{([A-Z_]+)\}\}/gu;

function templateYaml(template: WorkflowTemplate, checkout: TemplateCheckout): string {
  return checkout === "worktree" ? (template.worktreeYaml ?? template.yaml) : template.yaml;
}

/** The values the reader is asked for, in the order the document first uses them. */
export function templateFields(
  template: WorkflowTemplate,
  checkout: TemplateCheckout = "dedicated",
): TemplateFieldName[] {
  const names = [...templateYaml(template, checkout).matchAll(PLACEHOLDER)].map(
    (match) => match[1] ?? "",
  );
  return [...new Set(names)].filter(isFieldName);
}

export type FilledTemplate =
  | { status: "ok"; yaml: string }
  | { status: "invalid"; errors: Partial<Record<TemplateFieldName, string>> };

function fieldErrors(
  fields: readonly TemplateFieldName[],
  values: TemplateValues,
): Partial<Record<TemplateFieldName, string>> {
  const errors: Partial<Record<TemplateFieldName, string>> = {};
  for (const name of fields) {
    const value = values[name]?.trim() ?? "";
    const { label, pattern }: TemplateField = TEMPLATE_FIELDS[name];
    if (value === "") errors[name] = `${label} is required.`;
    else if (pattern !== undefined && !new RegExp(`^(?:${pattern})$`, "v").test(value)) {
      errors[name] = `Check the ${label.toLowerCase()}.`;
    }
  }
  return errors;
}

/** A Claude agent the template starts: where it is in the document, and the step's name. */
export interface TemplateAgent {
  step: string;
  path: (string | number)[];
}

export function templateAgents(template: WorkflowTemplate): TemplateAgent[] {
  const document = parseDocument(template.yaml);
  const claude = (path: (string | number)[]) =>
    document.getIn([...path, "agent", "provider"]) === "claude";
  if (claude(["run"])) return [{ step: "run", path: ["run"] }];
  const steps = document.get("steps");
  if (!isSeq(steps)) return [];
  return steps.items.flatMap((_item, index) => {
    const path = ["steps", index];
    return claude(path) ? [{ step: String(document.getIn([...path, "id"])), path }] : [];
  });
}

/** The models a reader picked, by step. A step without one keeps the daemon's default. */
export type TemplateModels = Partial<Record<string, string>>;

/** The document with every placeholder replaced, keeping its comments. */
export function fillWorkflowTemplate(
  template: WorkflowTemplate,
  values: TemplateValues,
  {
    name = template.id,
    models = {},
    checkout = "dedicated",
  }: { name?: string; models?: TemplateModels; checkout?: TemplateCheckout } = {},
): FilledTemplate {
  const errors = fieldErrors(templateFields(template, checkout), values);
  if (Object.keys(errors).length > 0) return { status: "invalid", errors };
  const yaml = templateYaml(template, checkout);
  const document = parseDocument(yaml);
  const fill = (text: string) =>
    text.replace(PLACEHOLDER, (found, key: string) => {
      const value = isFieldName(key) || key === "TIMEZONE" ? values[key] : undefined;
      return value?.trim() ?? found;
    });
  visit(document, {
    Pair(_key, pair) {
      if (!isSeq(pair.value)) return;
      const [only] = pair.value.items;
      const list = isScalar(only) ? LISTS.find((key) => only.value === `{{${key}}}`) : undefined;
      if (list === undefined) return;
      const logins = (values[list] ?? "").split(/[ ,]+/u).filter((login) => login !== "");
      pair.value.items = logins.map((login) => document.createNode(login));
    },
  });
  visit(document, {
    Scalar(_key, node) {
      if (typeof node.value === "string") node.value = fill(node.value);
    },
  });
  document.set("name", name);
  for (const { step, path } of templateAgents(template)) {
    const model = models[step];
    if (model !== undefined) document.setIn([...path, "agent", "model"], model);
  }
  return { status: "ok", yaml: writeKeepingSpacing(yaml, document) };
}

/** A placeholder still in any string of a document, so a half filled template is never saved. */
export function unfilledTemplatePlaceholder(value: unknown): string | undefined {
  if (typeof value === "string") {
    return [...value.matchAll(PLACEHOLDER)].find(
      ([, name = ""]) => isFieldName(name) || name === "TIMEZONE",
    )?.[0];
  }
  if (typeof value !== "object" || value === null) return undefined;
  for (const entry of Object.values(value)) {
    const found = unfilledTemplatePlaceholder(entry);
    if (found !== undefined) return found;
  }
  return undefined;
}
