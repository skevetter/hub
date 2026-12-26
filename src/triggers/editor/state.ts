import { parseTriggerDocument } from "../configuration/document.js";
import { useMemo, useState, type ChangeEvent } from "react";
import {
  newStepFormValue,
  firstStep,
  mergeTriggerForm,
  projectTriggerForm,
  triggerFormErrors,
  type TriggerFieldErrors,
  type TriggerFormValue,
} from "../configuration/editor.js";
import { describeTriggerYaml, triggerEventClause } from "../configuration/describe.js";
import { reservedStepIdErrors, saveFieldErrors } from "../step-form-model.js";
import {
  draftTriggerYaml,
  useEditorModeSwitch,
  type EditorMode,
  type EditorProjection,
} from "../editor-mode.js";
import type { TriggerSnapshot } from "../functions.js";

export type BrowserTrigger = TriggerSnapshot["triggers"][number];

export interface SaveFailure {
  readonly message: string;
}

export type TriggerEditorState = ReturnType<typeof useTriggerEditorState>;

/**
 * The editor holds one trigger in two representations and keeps them convertible. Whether a
 * conversion is possible is a fact about the document, not an accident discovered when the reader
 * clicks: the unavailable mode is disabled and the reason is on screen, so neither switching nor
 * saving can fail with a surprise.
 */
export function useTriggerEditorState({
  trigger,
  snapshot,
  legacy,
  saveFailure,
  onSave,
}: {
  trigger: BrowserTrigger | null;
  snapshot: TriggerSnapshot;
  legacy: boolean;
  saveFailure: SaveFailure | undefined;
  onSave: (yaml: string) => void;
}) {
  const representations = useEditorRepresentations(trigger, snapshot, legacy);
  const { mode, yaml, setYaml, form, setForm, initialProjection } = representations;
  const { submitted, save } = useSubmittedForm(form, onSave);
  const saved = useSavedFieldErrors(saveFailure, form, submitted);
  // What the mode the reader is *not* in would receive. In form mode that is the YAML the form
  // serialises to; in YAML mode it is the form the document projects onto.
  const other = useMemo(
    () => (mode === "form" ? mergeTriggerForm(yaml, form) : projectTriggerForm(yaml)),
    [mode, yaml, form],
  );
  const description = useMemo(
    () => describeEditor({ form, legacy, mode, other, yaml }),
    [form, legacy, mode, other, yaml],
  );
  const blocked = projectionBlock(other);
  // Nothing is marked wrong until the reader asks for something the form cannot do yet: a blank
  // new trigger is not a page of errors, it is a page nobody has filled in. Once they have asked,
  // the marks stay and follow what they type.
  const [refused, setRefused] = useState(false);
  const errors = useMemo(
    () => ({ ...triggerFormErrors(form), ...reservedStepIdErrors(form.steps) }),
    [form],
  );
  const refuse = () => setRefused(true);
  const { drafting, switchMode } = useEditorModeSwitch(representations, other, refuse);
  const reservedId = Object.keys(reservedStepIdErrors(form.steps)).length > 0;
  const submit = editorSubmit({ mode, other, yaml, onSave: save, refuse, reservedId });
  const openYaml = (next: string) => {
    setYaml(next);
    representations.setMode("yaml");
  };
  return {
    mode,
    yaml,
    form,
    ...opening(representations, openYaml),
    insertSource: insertSource({ mode, yaml, form, other }),
    description,
    errors: refused ? errors : NO_FIELD_ERRORS,
    fieldErrors: { ...(refused ? errors : NO_FIELD_ERRORS), ...saved },
    invalidDocument: mode === "form" && other.status === "invalid_document",
    documentError: editorDocumentError({ other, refused, errors, blocked }),
    // Legacy workflows are explained by their own alert; repeating the schema error underneath it
    // would say the same thing twice in less useful words.
    blocked: legacy || drafting ? undefined : blocked,
    canEditAsForm: mode === "form" || drafting || other.status === "editable",
    yamlOnly: isYamlOnly(trigger, initialProjection, other, yaml),
    setYaml,
    setForm,
    switchMode,
    submit,
  };
}

/**
 * Takes what a template or the service catalog wrote. It stays in the form when the form can show
 * it, and opens as YAML otherwise. A catalog entry only stays when it added a step the form shows.
 */
function opening(
  { mode, form, setForm, setYaml, setMode }: ReturnType<typeof useEditorRepresentations>,
  openYaml: (next: string) => void,
) {
  const show = (next: string, wanted: (value: TriggerFormValue) => boolean) => {
    const projected = projectTriggerForm(next);
    if (projected.status !== "editable" || !wanted(projected.value)) return openYaml(next);
    setYaml(next);
    setForm(projected.value);
    setMode("form");
  };
  return {
    openTemplate: (next: string) => show(next, () => true),
    insertYaml: (next: string) =>
      show(next, (value) => mode === "form" && value.steps.length > form.steps.length),
  };
}

/**
 * The save check names the step it refuses by its position in the form as it was submitted. That
 * mark goes as soon as the reader changes anything, including while the save is still in flight,
 * and comes back if the same refusal does.
 */
function useSavedFieldErrors(
  failure: SaveFailure | undefined,
  form: TriggerFormValue,
  submitted: TriggerFormValue,
) {
  const [saved, setSaved] = useState<{ errors: TriggerFieldErrors; form: TriggerFormValue }>();
  const [appliedFailure, setAppliedFailure] = useState<SaveFailure>();
  if (failure !== appliedFailure) {
    setAppliedFailure(failure);
    setSaved(
      failure === undefined
        ? undefined
        : { errors: saveFieldErrors(failure.message), form: submitted },
    );
  }
  return saved?.form === form ? saved.errors : NO_FIELD_ERRORS;
}

/** The form as it was when Save was pressed, which is what a save refusal speaks about. */
function useSubmittedForm(form: TriggerFormValue, onSave: (yaml: string) => void) {
  const [submitted, setSubmitted] = useState(form);
  const save = (yaml: string) => {
    setSubmitted(form);
    onSave(yaml);
  };
  return { submitted, save };
}

function useEditorRepresentations(
  trigger: BrowserTrigger | null,
  snapshot: TriggerSnapshot,
  legacy: boolean,
) {
  const initialForm = trigger?.draft ?? defaultForm(snapshot);
  const initialYaml = trigger?.yaml ?? "";
  const initialProjection = useMemo(() => projectTriggerForm(initialYaml), [initialYaml]);
  const initialMode =
    trigger === null || (initialProjection.status === "editable" && !legacy) ? "form" : "yaml";
  const [mode, setMode] = useState<EditorMode>(initialMode);
  const [yaml, setYaml] = useState(initialYaml);
  const [form, setForm] = useState<TriggerFormValue>(
    initialProjection.status === "editable" ? initialProjection.value : initialForm,
  );
  return { mode, setMode, yaml, setYaml, form, setForm, initialProjection };
}

/** The YAML a catalog entry would be added to. Undefined while the form cannot be written. */
function insertSource({
  mode,
  yaml,
  form,
  other,
}: {
  mode: EditorMode;
  yaml: string;
  form: TriggerFormValue;
  other: EditorProjection;
}): string | undefined {
  if (mode === "yaml") return yaml;
  if (other.status === "ok" || other.status === "invalid_document") return other.yaml;
  return yaml === "" ? draftTriggerYaml(form) : undefined;
}

function projectionBlock(other: EditorProjection) {
  return other.status === "ok" || other.status === "editable" ? undefined : other.reason;
}

function editorSubmit({
  mode,
  other,
  yaml,
  onSave,
  refuse,
  reservedId,
}: {
  mode: EditorMode;
  other: EditorProjection;
  yaml: string;
  onSave: (yaml: string) => void;
  refuse: () => void;
  reservedId: boolean;
}) {
  return (event: ChangeEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mode === "yaml") onSave(yaml);
    else if (!reservedId && other.status === "ok") onSave(other.yaml);
    else refuse();
  };
}

function describeEditor({
  form,
  legacy,
  mode,
  other,
  yaml,
}: {
  form: TriggerFormValue;
  legacy: boolean;
  mode: EditorMode;
  other: EditorProjection;
  yaml: string;
}) {
  if (legacy) return undefined;
  if (mode === "yaml") return describeTriggerYaml(yaml);
  if (other.status === "ok" || other.status === "invalid_document") {
    const summary = describeTriggerYaml(other.yaml);
    if (summary !== undefined) return summary;
  }
  return describeUnprojectedEditor(form, yaml);
}

export function describeUnprojectedEditor(form: TriggerFormValue, yaml: string) {
  if (yaml !== "") return `When ${triggerEventClause(form.event)}, run the configured action.`;
  const daemons = [form.daemon, ...(form.fallbackDaemons ?? [])].filter((name) => name !== "");
  const target = daemons.length === 0 ? "the selected daemon" : `daemon ${daemons.join(", then ")}`;
  const action =
    firstStep(form).action === "script"
      ? "a script"
      : firstStep(form).agent || "the selected agent";
  return `When ${triggerEventClause(form.event)}, run ${action} on ${target}.`;
}

/** A valid document the form cannot show, such as a template's, is not a broken one. */
function isYamlOnly(
  trigger: BrowserTrigger | null,
  initialProjection: ReturnType<typeof projectTriggerForm>,
  other: EditorProjection,
  yaml: string,
): boolean {
  if (trigger !== null && initialProjection.status === "yaml_only") return true;
  if (other.status !== "yaml_only") return false;
  try {
    parseTriggerDocument(yaml);
    return true;
  } catch {
    return false;
  }
}

function editorDocumentError({
  other,
  refused,
  errors,
  blocked,
}: {
  other: EditorProjection;
  refused: boolean;
  errors: TriggerFieldErrors;
  blocked: string | undefined;
}) {
  return other.status === "invalid_document" || (refused && Object.keys(errors).length === 0)
    ? blocked
    : undefined;
}

const NO_FIELD_ERRORS: TriggerFieldErrors = {};

/**
 * A new trigger starts from what the organization already has: its Slack workspace, its daemon.
 * The working directory is the one thing nobody but the reader knows — a prefilled path that does
 * not exist on the daemon was accepted as it was, and the first run failed on it — so it stays
 * empty until they type the real one.
 */
function defaultForm(snapshot: TriggerSnapshot): TriggerFormValue {
  const slack = snapshot.connections.find(({ provider }) => provider === "slack");
  const daemon =
    snapshot.daemons.find(({ presence }) => presence === "connected") ?? snapshot.daemons[0];
  return {
    name: "new-trigger",
    enabled: true,
    event: slack === undefined ? "manual.run" : "slack.mention",
    connection: slack?.slug ?? "",
    allowedUsers: "*",
    qualifiers: {},
    daemon: daemon?.slug ?? "",
    cwd: "",
    runMaxRuntime: "",
    steps: [
      newStepFormValue({
        githubDuration: "1h",
        prompt:
          "Handle this request in the originating conversation.\n\nWhen hub.reply is available, use it for useful progress updates and your final user-facing response. Call hub.finish_execution once the request is complete.\n\nRequest:\n${{ paseo.prompt }}",
      }),
    ],
  };
}
