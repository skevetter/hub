import { useCallback } from "react";

import { ConfirmAction } from "../components/app/confirm-action.js";
import { Button } from "../components/ui/button.js";
import {
  checkoutLimit,
  hasCheckoutOptions,
  replacedOptions,
  withCheckoutLimit,
  type CheckoutLimit,
} from "./configuration/checkout-limit.js";
import { sharedYamlField } from "./configuration/editor.js";
import { patchStepAt, stepAt, stepFieldKey, type StepFieldProps } from "./step-form-model.js";

const LABEL = "Limit to the checkout";

const together = new Intl.ListFormat("en", { type: "conjunction" });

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
        Nobody can answer a permission prompt. One open for 2 minutes fails the run.
      </p>
      {limit === undefined ? null : (
        <CheckoutLimitOffer
          limit={limit}
          mode={step.mode}
          providerOptions={step.providerOptions}
          disabled={locked || options === undefined}
          onApply={apply}
        />
      )}
    </div>
  );
}

/**
 * What the button would do, said as an offer: the explanation describes the step only once the
 * limit is in it. Options the author already wrote under the same names are lost, so ask first.
 */
function CheckoutLimitOffer({
  limit,
  mode,
  providerOptions,
  disabled,
  onApply,
}: {
  limit: CheckoutLimit;
  mode: string;
  providerOptions: string;
  disabled: boolean;
  onApply: () => void;
}) {
  const replaced = replacedOptions(limit, providerOptions);
  if (mode === limit.mode && hasCheckoutOptions(limit, providerOptions)) {
    return <p className="max-w-prose text-pretty">{limit.explanation}</p>;
  }
  return (
    <>
      <p className="max-w-prose text-pretty">
        Not set on this step. {LABEL} would change it so that: {limit.explanation}
      </p>
      {replaced.length === 0 ? (
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onApply}>
          {LABEL}
        </Button>
      ) : (
        <ConfirmAction
          label={LABEL}
          busy={disabled}
          title="Replace your provider options?"
          description={`This replaces ${together.format(replaced)} in Advanced provider options. Other options stay.`}
          confirmLabel="Replace them"
          cancelLabel="Keep mine"
          onConfirm={onApply}
        />
      )}
    </>
  );
}
