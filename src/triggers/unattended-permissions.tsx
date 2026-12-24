import { useCallback } from "react";

import { Button } from "../components/ui/button.js";
import { checkoutLimit, withCheckoutLimit } from "./configuration/checkout-limit.js";
import { sharedYamlField } from "./configuration/editor.js";
import { patchStepAt, stepAt, stepFieldKey, type StepFieldProps } from "./step-form-model.js";

/** Says what happens to a permission prompt, and offers to keep the agent inside its checkout. */
export function UnattendedPermissions({
  form,
  onChange,
  index,
  provider,
}: Pick<StepFieldProps, "form" | "onChange" | "index"> & {
  provider: string | undefined;
}) {
  const limit = provider === undefined ? undefined : checkoutLimit(provider);
  const step = stepAt(form, index);
  const options = limit === undefined ? undefined : withCheckoutLimit(limit, step.providerOptions);
  const locked =
    sharedYamlField(form, stepFieldKey(index, "mode")).disabled === true ||
    sharedYamlField(form, stepFieldKey(index, "providerOptions")).disabled === true;
  const apply = useCallback(() => {
    if (limit === undefined || options === undefined) return;
    onChange(patchStepAt(form, index, { mode: limit.mode, providerOptions: options }));
  }, [form, index, limit, onChange, options]);

  return (
    <div className="grid justify-items-start gap-2 text-sm text-muted-foreground">
      <p className="max-w-prose text-pretty">
        Nobody can answer a permission prompt during a run. One left open for 2 minutes fails the
        run and names what it asked for.
      </p>
      {limit === undefined ? null : (
        <>
          <p className="max-w-prose text-pretty">{limit.explanation}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={locked || options === undefined}
            onClick={apply}
          >
            Limit to the checkout
          </Button>
        </>
      )}
    </div>
  );
}
