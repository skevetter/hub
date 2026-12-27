import { isMap, type Document } from "yaml";

import {
  HttpRequestSchema,
  validateHttpRequest,
  type HttpRequest,
  type RequestBody,
} from "../../config/request-step.js";
import { MAX_NOTIFY_TEMPLATE_LENGTH } from "../../config/notify-step.js";
import {
  deleteIfPresent,
  sameValue,
  setIfChanged,
  setOptional,
  type YamlPath,
} from "./editor-yaml.js";

/** The fields of a request or a notify step. Other actions keep them blank. */
export interface RequestStepFormValue {
  requestMethod: string;
  requestUrl: string;
  /** One `name: value` per line. */
  requestHeaders: string;
  /** Text is sent as written; JSON is a value Hub encodes. */
  requestBodyKind: RequestBodyKind;
  requestBody: string;
  notifyMessage: string;
}

export type RequestBodyKind = "none" | "text" | "json";

export type RequestStepField = keyof RequestStepFormValue;

export const BLANK_REQUEST_FIELDS: RequestStepFormValue = {
  requestMethod: "POST",
  requestUrl: "",
  requestHeaders: "",
  requestBodyKind: "none",
  requestBody: "",
  notifyMessage: "",
};

export function projectRequestFields(request: HttpRequest): Partial<RequestStepFormValue> {
  const { body } = request;
  return {
    requestMethod: request.method,
    requestUrl: request.url,
    requestHeaders: Object.entries(request.headers ?? {})
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n"),
    ...(body === undefined ? {} : projectBody(body)),
  };
}

function projectBody(body: RequestBody): Partial<RequestStepFormValue> {
  return typeof body === "string"
    ? { requestBodyKind: "text", requestBody: body }
    : { requestBodyKind: "json", requestBody: JSON.stringify(body, null, 2) };
}

function parseHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const colon = line.indexOf(":");
    if (colon < 1) throw new Error("Write each header as name: value, one per line.");
    const name = line.slice(0, colon).trim();
    if (Object.hasOwn(headers, name)) throw new Error(`The header ${name} is written twice.`);
    headers[name] = line.slice(colon + 1).trim();
  }
  return headers;
}

function bodyValue(step: RequestStepFormValue): RequestBody | undefined {
  if (step.requestBodyKind === "none") return undefined;
  if (step.requestBodyKind === "text") return step.requestBody;
  try {
    return HttpRequestSchema.shape.body.parse(JSON.parse(step.requestBody));
  } catch {
    throw new Error("The body must be valid JSON.");
  }
}

export function requestDocument(step: RequestStepFormValue): Record<string, unknown> {
  const headers = parseHeaders(step.requestHeaders);
  const body = bodyValue(step);
  return {
    method: step.requestMethod,
    url: step.requestUrl.trim(),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(body === undefined ? {} : { body }),
  };
}

/** Writes what changed under `request`, down to the header or body key, keeping the rest. */
export function patchRequest(
  document: Document,
  base: YamlPath,
  previous: RequestStepFormValue,
  next: RequestStepFormValue,
): void {
  const path = [...base, "request"];
  if (!isMap(document.getIn(path, true))) {
    setIfChanged(document, path, requestDocument(next));
    return;
  }
  if (previous.requestMethod !== next.requestMethod) {
    setIfChanged(document, [...path, "method"], next.requestMethod);
  }
  if (previous.requestUrl !== next.requestUrl) {
    setIfChanged(document, [...path, "url"], next.requestUrl.trim());
  }
  if (previous.requestHeaders !== next.requestHeaders) {
    const headers = parseHeaders(next.requestHeaders);
    if (Object.keys(headers).length === 0) deleteIfPresent(document, [...path, "headers"]);
    else patchValue(document, [...path, "headers"], parseHeaders(previous.requestHeaders), headers);
  }
  if (
    previous.requestBodyKind !== next.requestBodyKind ||
    previous.requestBody !== next.requestBody
  ) {
    const body = bodyValue(next);
    if (body === undefined) deleteIfPresent(document, [...path, "body"]);
    else patchValue(document, [...path, "body"], bodyValue(previous), body);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Changes an object key by key, so that the comments and styles of the others stay. */
function patchValue(document: Document, path: YamlPath, before: unknown, after: unknown): void {
  if (!isRecord(before) || !isRecord(after) || !isMap(document.getIn(path, true))) {
    if (!sameValue(before, after)) setIfChanged(document, path, after);
    return;
  }
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) setOptional(document, [...path, key], undefined);
  }
  for (const [key, value] of Object.entries(after)) {
    patchValue(document, [...path, key], before[key], value);
  }
}

export function patchNotify(
  document: Document,
  base: YamlPath,
  previous: RequestStepFormValue,
  next: RequestStepFormValue,
): void {
  const path = [...base, "notify"];
  if (!isMap(document.getIn(path, true))) {
    setIfChanged(document, path, { message: next.notifyMessage });
  } else if (previous.notifyMessage !== next.notifyMessage) {
    setIfChanged(document, [...path, "message"], next.notifyMessage);
  }
}

export function notifyErrors(
  step: RequestStepFormValue,
): Partial<Record<RequestStepField, string>> {
  if (step.notifyMessage.trim() === "") return { notifyMessage: "Message is required." };
  if (step.notifyMessage.length <= MAX_NOTIFY_TEMPLATE_LENGTH) return {};
  return {
    notifyMessage: `A message has at most ${String(MAX_NOTIFY_TEMPLATE_LENGTH)} characters.`,
  };
}

export function requestErrors(
  step: RequestStepFormValue & { githubConnection: string },
): Partial<Record<RequestStepField, string>> {
  if (step.requestUrl.trim() === "") return { requestUrl: "URL is required." };
  try {
    parseHeaders(step.requestHeaders);
  } catch (cause) {
    return { requestHeaders: message(cause) };
  }
  try {
    bodyValue(step);
  } catch (cause) {
    return { requestBody: message(cause) };
  }
  try {
    validateHttpRequest(
      HttpRequestSchema.parse(requestDocument(step)),
      step.githubConnection.trim() || undefined,
    );
    return {};
  } catch (cause) {
    const text = message(cause);
    if (text.includes("header")) return { requestHeaders: text };
    return text.includes("body") ? { requestBody: text } : { requestUrl: text };
  }
}

/** The validators' messages are fragments. A form error is a sentence. */
function message(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  const opened = text.replace(/^request url\b/u, "request URL");
  const sentence = `${opened.charAt(0).toUpperCase()}${opened.slice(1)}`;
  return sentence.endsWith(".") ? sentence : `${sentence}.`;
}
