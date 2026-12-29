import crypto from "crypto";
import { env } from "../../config/env";

export function frontendUrl(path: string): string {
  const base = (env.CLIENT_URL.split(",")[0] || "http://localhost:3000").trim().replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

export function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function isUniqueViolation(err: unknown): boolean {
  return getErrorCode(err) === "23505";
}

export function isForeignKeyViolation(err: unknown): boolean {
  return getErrorCode(err) === "23503";
}

export function isCheckViolation(err: unknown): boolean {
  return getErrorCode(err) === "23514";
}

export function num(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function makeSecureToken(): { token: string; hash: string; expiresAt: string } {
  const token = crypto.randomBytes(32).toString("hex");
  const hash = crypto.createHash("sha256").update(token).digest("hex");
  const expiresAt = new Date(Date.now() + env.HRM_SHIFT_TOKEN_TTL_HOURS * 60 * 60 * 1000).toISOString();
  return { token, hash, expiresAt };
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token.trim()).digest("hex");
}

/** Single-use expiring token for Cash payout employee confirmation links. */
export function makePayoutToken(): { token: string; hash: string; expiresAt: string } {
  const token = crypto.randomBytes(32).toString("hex");
  const hash = hashToken(token);
  const expiresAt = new Date(Date.now() + env.HRM_PAYOUT_TOKEN_TTL_HOURS * 60 * 60 * 1000).toISOString();
  return { token, hash, expiresAt };
}

export function dateKey(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? "").slice(0, 10);
}

export function isValidDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
