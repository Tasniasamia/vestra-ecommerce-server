import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt, { type SignOptions } from "jsonwebtoken";
import { env } from "../config/env";
import type { JwtPayload } from "../types";

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export async function comparePassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/** Generate a cryptographically secure 6-digit numeric OTP. */
export function generateOtp(): string {
  return String(crypto.randomInt(100_000, 1_000_000));
}

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function signAccessToken(payload: JwtPayload): string {
  const options: SignOptions = { expiresIn: env.JWT_ACCESS_EXPIRES_IN as SignOptions["expiresIn"] };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, options);
}

export function signRefreshToken(payload: JwtPayload): string {
  const options: SignOptions = { expiresIn: env.JWT_REFRESH_EXPIRES_IN as SignOptions["expiresIn"] };
  return jwt.sign(payload, env.JWT_REFRESH_SECRET, options);
}

export function verifyAccessToken(token: string): JwtPayload {
  return jwt.verify(token, env.JWT_ACCESS_SECRET) as JwtPayload;
}

export function verifyRefreshToken(token: string): JwtPayload {
  return jwt.verify(token, env.JWT_REFRESH_SECRET) as JwtPayload;
}

/** Extract exact expiration metadata from a signed JWT so frontend timers match backend expiry. */
export function getTokenExpiryMeta(token: string): { expiresIn: number; expiresAt: string } {
  const decoded = jwt.decode(token) as { exp?: number } | null;
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = decoded?.exp ?? nowSec;
  return {
    expiresIn: Math.max(0, expSec - nowSec),
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}
