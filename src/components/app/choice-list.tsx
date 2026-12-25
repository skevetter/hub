import { useCallback, type ChangeEvent, type ReactNode } from "react";

export interface Choice {
  value: string;
  label: ReactNode;
  description?: ReactNode;
}

/**
 * Pick one record of a few, where each takes two lines to tell apart. A row of `SegmentedControl`
 * cannot hold them, and a `Combobox` would hide what there is to choose from.
 */
export function ChoiceList({
  label,
  name,
  choices,
  value,
  onChange,
}: {
  label: string;
  name: string;
  choices: readonly Choice[];
  value: string | undefined;
  onChange: (value: string) => void;
}) {
  const choose = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value),
    [onChange],
  );
  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">{label}</legend>
      <div className="grid max-h-64 divide-y divide-border overflow-y-auto border-y border-border">
        {choices.map((choice) => (
          <label key={choice.value} className="flex cursor-pointer items-start gap-3 py-3">
            <input
              type="radio"
              name={name}
              value={choice.value}
              checked={choice.value === value}
              onChange={choose}
              className="mt-1 size-4 shrink-0 accent-primary"
            />
            <span className="grid min-w-0 gap-0.5 break-words">
              <span>{choice.label}</span>
              {choice.description === undefined ? null : (
                <span className="text-xs text-muted-foreground">{choice.description}</span>
              )}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
