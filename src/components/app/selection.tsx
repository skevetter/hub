import { useCallback, useId, type ChangeEvent, type ReactNode } from "react";

import { CheckboxInput } from "../ui/checkbox.js";
import { CheckboxField } from "./checkbox-field.js";

export interface RowSelection {
  /** Names the record, for a reader that cannot see which row the box is in. */
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

/** The box that adds a row to the selection. */
export function SelectionBox({ label, checked, onChange }: RowSelection) {
  const id = useId();
  const change = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => onChange(event.target.checked),
    [onChange],
  );
  return (
    <label htmlFor={id} className="-m-2 flex w-fit cursor-pointer p-2 max-md:p-3.5">
      <span className="sr-only">{label}</span>
      <CheckboxInput id={id} checked={checked} onChange={change} />
    </label>
  );
}

/**
 * Stands over a list whose rows can be selected: select every row shown, say how many are
 * selected, and offer what can be done to them. The actions appear only once something is.
 */
export function SelectionBar({
  id,
  shown,
  selected,
  onToggleAll,
  children,
}: {
  id: string;
  /** How many rows there are to select. */
  shown: number;
  selected: number;
  onToggleAll: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div className="mb-3 flex min-h-9 flex-wrap items-center gap-x-4 gap-y-2 max-md:min-h-11">
      <CheckboxField
        id={id}
        label={selected === 0 ? "Select all" : `${String(selected)} selected`}
        checked={selected === shown}
        onChange={onToggleAll}
      />
      {selected === 0 ? null : <div className="flex flex-wrap gap-2">{children}</div>}
    </div>
  );
}
