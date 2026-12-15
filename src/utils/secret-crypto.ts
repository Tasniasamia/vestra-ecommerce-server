import crypto from "crypto";
import { env } from "../config/env";

const ALGO = "aes-256-gcm";

function deriveKey(): Buffer {
  return crypto.createHash("sha256").update(env.JWT_ACCESS_SECRET).digest();
}

export function encryptCredentials(creds: Record<string, string>): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, deriveKey(), iv);
  const plaintext = JSON.stringify(creds);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptCredentials(payload: string): Record<string, string> {
  if (!payload) return {};
  try {
    const [ivHex, tagHex, dataHex] = payload.split(":");
    if (!ivHex || !tagHex || !dataHex) return {};
    const decipher = crypto.createDecipheriv(ALGO, deriveKey(), Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, "hex")),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString("utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}
