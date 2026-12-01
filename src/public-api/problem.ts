import { randomUUID } from "node:crypto";
import { ProblemSchema } from "./contracts.js";

export function requestIdentifier(request: Pick<Request, "headers">): string {
  const value = request.headers.get("x-request-id");
  return value !== null && /^[A-Za-z0-9._-]{1,128}$/u.test(value) ? value : randomUUID();
}

export interface ProblemDetails {
  requestId: string;
  status: number;
  code: string;
  title: string;
  detail: string;
  issues?: readonly { path: readonly (string | number)[]; message: string }[] | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
}

export function problem(details: ProblemDetails): Response {
  const { requestId, status, code, title, detail, issues, headers } = details;
  return Response.json(
    ProblemSchema.parse({
      type: `https://paseo.sh/problems/${code.replaceAll("_", "-")}`,
      title,
      status,
      detail,
      code,
      requestId,
      ...(issues === undefined ? {} : { issues }),
    }),
    {
      status,
      headers: {
        "content-type": "application/problem+json",
        "x-request-id": requestId,
        ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
        ...headers,
      },
    },
  );
}
