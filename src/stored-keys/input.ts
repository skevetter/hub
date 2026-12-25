import { z } from "zod";

const MAX_HOSTS = 10;

/** The host as `URL.host` spells it, so it can be compared with a request's without rewriting. */
function isHost(value: string): boolean {
  try {
    return new URL(`https://${value}`).host === value;
  } catch {
    return false;
  }
}

const host = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isHost, "Use a host name such as api.example.com, without https:// or a path.");

export const storedKeyInputSchema = z.object({
  name: z
    .string()
    .trim()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, "Use lowercase letters, digits and single hyphens."),
  hosts: z.array(host).min(1, "Name at least one host.").max(MAX_HOSTS),
  /** One line, because it goes into a header. Short values could not be redacted safely. */
  value: z
    .string()
    .min(8, "Use at least 8 characters.")
    .max(8192)
    .regex(/^[\t\x20-\x7e]+$/u, "Use printable characters on one line."),
});

export type StoredKeyInput = z.infer<typeof storedKeyInputSchema>;
