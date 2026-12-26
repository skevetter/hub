import { useCallback } from "react";

import { FormField, type FieldControl } from "../components/app/form-field.js";
import { SegmentedControl, type SegmentedOption } from "../components/app/segmented-control.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import type { RequestBodyKind } from "./configuration/editor-request.js";
import { sharedYamlField } from "./configuration/editor.js";
import { stepFieldState, stepUpdate } from "./step-fields.js";
import {
  patchStepAt,
  stepAt,
  stepFieldId,
  stepFieldKey,
  type StepFieldProps,
} from "./step-form-model.js";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

const BODY_OPTIONS: readonly SegmentedOption[] = [
  { value: "none", label: "No body", hint: "Send no body." },
  { value: "text", label: "Text", hint: "Send this text as written." },
  { value: "json", label: "JSON", hint: "Send this value as JSON." },
];

function parseBodyKind(value: string): RequestBodyKind {
  return value === "text" || value === "json" ? value : "none";
}

/** One HTTPS request: where it goes, what it carries. */
export function StepRequestFields(props: StepFieldProps) {
  const step = stepAt(props.form, props.index);
  return (
    <>
      <MethodField {...props} />
      <RequestText
        {...props}
        field="requestUrl"
        id="trigger-request-url"
        label="URL"
        description="An https URL with a literal host. The path and query can read inputs and earlier steps' outputs."
        required
      />
      <RequestText
        {...props}
        field="requestHeaders"
        id="trigger-request-headers"
        label="Headers"
        description="One name: value per line. A value can read a stored key, ${{ paseo.keys.name }}, or a connection's token, ${{ paseo.connections.name.token }}."
        multiline
      />
      {step.requestMethod === "GET" && step.requestBodyKind === "none" ? null : (
        <BodyFields {...props} />
      )}
    </>
  );
}

/** The message a notification sends. */
export function StepNotifyFields(props: StepFieldProps) {
  return (
    <RequestText
      {...props}
      field="notifyMessage"
      id="trigger-notify-message"
      label="Message"
      description="It can read inputs and earlier steps' outputs. It goes where this trigger's alerts go."
      required
      multiline
    />
  );
}

function BodyFields(props: StepFieldProps) {
  const { form, index, onChange } = props;
  const { requestBodyKind } = stepAt(form, index);
  const kind = stepFieldState(props, "requestBodyKind");
  const change = useCallback(
    (value: string) =>
      onChange(patchStepAt(form, index, { requestBodyKind: parseBodyKind(value) })),
    [form, index, onChange],
  );
  return (
    <>
      <fieldset disabled={kind.disabled}>
        <SegmentedControl
          label="Body"
          description="Body"
          value={requestBodyKind}
          onChange={change}
          options={BODY_OPTIONS}
        />
      </fieldset>
      {requestBodyKind === "none" ? null : (
        <RequestText
          {...props}
          field="requestBody"
          id="trigger-request-body"
          label={requestBodyKind === "json" ? "Body (JSON)" : "Body text"}
          description="Text in it can read inputs and earlier steps' outputs."
          multiline
        />
      )}
    </>
  );
}

function MethodField(props: StepFieldProps) {
  const { form, index, onChange } = props;
  const value = stepAt(form, index).requestMethod;
  const pick = useCallback(
    (requestMethod: string) => onChange(patchStepAt(form, index, { requestMethod })),
    [form, index, onChange],
  );
  const select = useCallback(
    (control: FieldControl) => (
      <Select value={value} onValueChange={pick}>
        <SelectTrigger {...control}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {METHODS.map((method) => (
            <SelectItem key={method} value={method}>
              {method}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ),
    [value, pick],
  );
  return (
    <FormField
      id={stepFieldId("trigger-request-method", index)}
      label="Method"
      {...sharedYamlField(form, stepFieldKey(index, "requestMethod"))}
    >
      {select}
    </FormField>
  );
}

interface RequestTextProps extends StepFieldProps {
  field: "requestUrl" | "requestHeaders" | "requestBody" | "notifyMessage";
  id: string;
  label: string;
  description: string;
  required?: boolean;
  multiline?: boolean;
}

function RequestText({
  field,
  id,
  label,
  description,
  required,
  multiline,
  ...props
}: RequestTextProps) {
  const { form, index, onChange } = props;
  const change = useCallback(
    (value: string) => stepUpdate({ ...props, form, index, onChange })(field, value),
    [props, form, index, onChange, field],
  );
  return (
    <FormField
      id={stepFieldId(id, index)}
      label={label}
      description={description}
      kind={multiline === true ? "multiline" : "text"}
      name={field}
      value={stepAt(form, index)[field]}
      onChange={change}
      required={required === true}
      {...stepFieldState(props, field)}
    />
  );
}
