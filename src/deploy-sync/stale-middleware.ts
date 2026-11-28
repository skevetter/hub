import { createMiddleware } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";

import { logger } from "../logger.js";
import { BUILD_HEADER, BUILD_ID } from "./build-id.js";
import { guardServerFunction } from "./stale-call.js";

export const staleServerFunctionMiddleware = createMiddleware().server(
  ({ next, request, handlerType }) =>
    guardServerFunction({
      request,
      handlerType,
      next: () => next(),
      nameBuild: () => setResponseHeader(BUILD_HEADER, BUILD_ID),
      warn: (fields) => logger.warn(fields, "Stale server function call from an open tab"),
    }),
);
