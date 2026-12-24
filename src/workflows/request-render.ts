import type { HttpRequest, RequestBody } from "../config/request-step.js";
import type { JsonValue } from "../config/compiler.js";
import {
  evaluateExpression,
  parseExpression,
  renderExpressionTemplate,
  type ExpressionContext,
} from "./expression.js";

export const MAX_REQUEST_BODY_BYTES = 256 * 1024;

const EXPRESSION = /\$\{\{.*?\}\}/gsu;
const WHOLE_EXPRESSION = /^\$\{\{((?:(?!\}\}).)*)\}\}$/su;

export interface RenderedRequest {
  url: URL;
  body: string | undefined;
  contentType: string | undefined;
}

/** The URL and body with run data filled in. Headers are resolved separately, at send time. */
export function renderRequest(request: HttpRequest, context: ExpressionContext): RenderedRequest {
  const url = renderUrl(request.url, context);
  const { body } = request;
  if (body === undefined) return { url, body: undefined, contentType: undefined };
  const text =
    typeof body === "string"
      ? renderExpressionTemplate(body, context)
      : JSON.stringify(renderValue(body, context));
  if (Buffer.byteLength(text) > MAX_REQUEST_BODY_BYTES) {
    throw new Error(`request body is larger than ${String(MAX_REQUEST_BODY_BYTES / 1024)} KiB`);
  }
  const contentType =
    typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8";
  return { url, body: text, contentType };
}

/** Run data in a URL is percent-encoded, so it stays inside the segment or value it was put in. */
function renderUrl(template: string, context: ExpressionContext): URL {
  const rendered = template.replace(EXPRESSION, (expression) =>
    encodeURIComponent(renderExpressionTemplate(expression, context)),
  );
  const [path = ""] = rendered.split("?", 1);
  if (path.split(/[/\\]/u).some((segment) => /^(?:\.|%2e){1,2}$/iu.test(segment))) {
    throw new Error("request url must not contain a . or .. path segment");
  }
  return new URL(rendered);
}

/** A string that is one whole expression keeps the value's type, so a number stays a number. */
function renderValue(body: RequestBody, context: ExpressionContext): JsonValue {
  if (typeof body === "string") {
    const whole = WHOLE_EXPRESSION.exec(body)?.[1];
    return whole === undefined
      ? renderExpressionTemplate(body, context)
      : evaluateExpression(parseExpression(whole), context);
  }
  if (Array.isArray(body)) return body.map((item) => renderValue(item, context));
  if (typeof body !== "object" || body === null) return body;
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [key, renderValue(value, context)]),
  );
}
