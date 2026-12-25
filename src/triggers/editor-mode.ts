import { useState } from "react";
import {
  createTriggerYaml,
  type mergeTriggerForm,
  type projectTriggerForm,
  type TriggerFormValue,
} from "./configuration/editor.js";

export type EditorMode = "form" | "yaml";

/** What the view the reader is not in would receive. */
export type EditorProjection =
  | ReturnType<typeof mergeTriggerForm>
  | ReturnType<typeof projectTriggerForm>;

/**
 * Moving between the form and the YAML. A half-filled new form opens in YAML as a draft with its
 * blanks left blank, and while the draft is untouched the form still owns it.
 */
export function useEditorModeSwitch(
  {
    mode,
    yaml,
    form,
    setForm,
    setYaml,
    setMode,
  }: {
    mode: EditorMode;
    yaml: string;
    form: TriggerFormValue;
    setForm: (form: TriggerFormValue) => void;
    setYaml: (yaml: string) => void;
    setMode: (mode: EditorMode) => void;
  },
  other: EditorProjection,
  refuse: () => void,
) {
  const [draft, setDraft] = useState<string>();
  const drafting = mode === "yaml" && yaml === draft;

  const applyOtherView = (): boolean => {
    if (other.status === "ok" || other.status === "invalid_document") setYaml(other.yaml);
    else if (other.status === "editable") setForm(other.value);
    else {
      const opened = yaml === "" && mode === "form" ? draftTriggerYaml(form) : undefined;
      if (opened === undefined) return false;
      setYaml(opened);
      setDraft(opened);
    }
    return true;
  };

  const switchMode = (next: EditorMode) => {
    if (next === mode) return;
    if (drafting) setYaml("");
    else if (!applyOtherView()) return refuse();
    setMode(next);
    window.scrollTo({ top: 0 });
  };

  return { drafting, switchMode };
}

/** Undefined when a field holds something that cannot be written at all. */
export function draftTriggerYaml(form: TriggerFormValue): string | undefined {
  try {
    return createTriggerYaml(form, { unfinished: true });
  } catch {
    return undefined;
  }
}
