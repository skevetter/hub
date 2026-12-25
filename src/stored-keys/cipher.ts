import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export const MIN_SECRETS_KEY_LENGTH = 32;
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface KeyCipher {
  /** `context` is not secret. Opening needs the same one, so a moved value does not decrypt. */
  seal(value: string, context: string): string;
  open(sealed: string, context: string): string;
}

/** The secret lives outside the database, so a copy of the database holds no usable key. */
export function createKeyCipher(secret: string): KeyCipher {
  if (secret.length < MIN_SECRETS_KEY_LENGTH) {
    throw new Error(
      `PASEO_HUB_SECRETS_KEY must have at least ${String(MIN_SECRETS_KEY_LENGTH)} characters`,
    );
  }
  const key = Buffer.from(hkdfSync("sha256", secret, "", "paseo-hub:stored-keys:v1", 32));
  return {
    seal(value, context) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, key, iv);
      cipher.setAAD(Buffer.from(context));
      const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    },
    open(sealed, context) {
      const bytes = Buffer.from(sealed, "base64");
      const decipher = createDecipheriv(ALGORITHM, key, bytes.subarray(0, IV_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([
        decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}
