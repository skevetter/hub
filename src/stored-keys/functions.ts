import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import { respondOk, type Result } from "../contract/respond.js";
import { respondWithFailure } from "../failures/index.js";
import { getApplication } from "../server/runtime.js";
import type { KeyTestResult } from "../services/test-key.js";
import type { StoredKeyList } from "./dashboard.js";
import { storedKeyInputSchema } from "./input.js";

const scopeSchema = z.object({ organizationSlug: z.string().trim().min(1).max(100) });

async function storedKeyDashboard() {
  const dashboard = (await getApplication()).storedKeyDashboard;
  if (dashboard == null) throw new Error("stored key dashboard unavailable");
  return dashboard;
}

function failure(error: unknown, operation: string, organizationSlug: string, fallback: string) {
  return respondWithFailure(
    error,
    { operation, component: "stored-keys", organizationSlug },
    { fallback },
  );
}

export const listStoredKeys = createServerFn({ method: "GET" })
  .validator(scopeSchema)
  .handler(async ({ data }): Promise<Result<StoredKeyList>> => {
    setResponseHeader("cache-control", "private, no-store");
    try {
      const dashboard = await storedKeyDashboard();
      return respondOk(await dashboard.list(getRequest(), data.organizationSlug));
    } catch (error) {
      return failure(
        error,
        "stored-keys.read",
        data.organizationSlug,
        "Hub couldn't load the stored keys.",
      );
    }
  });

export const saveStoredKey = createServerFn({ method: "POST" })
  .validator(scopeSchema.extend({ key: storedKeyInputSchema }))
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const dashboard = await storedKeyDashboard();
      await dashboard.save(getRequest(), data.organizationSlug, data.key);
      return respondOk(null);
    } catch (error) {
      return failure(
        error,
        "stored-keys.save",
        data.organizationSlug,
        "Hub couldn't save the key.",
      );
    }
  });

export const removeStoredKey = createServerFn({ method: "POST" })
  .validator(scopeSchema.extend({ name: z.string().min(1).max(64) }))
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const dashboard = await storedKeyDashboard();
      await dashboard.remove(getRequest(), data.organizationSlug, data.name);
      return respondOk(null);
    } catch (error) {
      return failure(
        error,
        "stored-keys.remove",
        data.organizationSlug,
        "Hub couldn't delete the key.",
      );
    }
  });

export const testStoredKey = createServerFn({ method: "POST" })
  .validator(scopeSchema.extend({ serviceId: z.string().max(64), name: z.string().min(1).max(64) }))
  .handler(async ({ data }): Promise<Result<KeyTestResult>> => {
    try {
      const dashboard = await storedKeyDashboard();
      return respondOk(
        await dashboard.test(getRequest(), data.organizationSlug, {
          serviceId: data.serviceId,
          name: data.name,
        }),
      );
    } catch (error) {
      return failure(
        error,
        "stored-keys.test",
        data.organizationSlug,
        "Hub couldn't test the key.",
      );
    }
  });
