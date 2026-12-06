import { query } from "../config/db";
import type { OtpPurpose } from "../types";

export interface OtpRecord {
  id: string;
  user_id: string;
  email: string;
  otp_hash: string;
  purpose: OtpPurpose;
  attempts: number;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

export const OtpModel = {
  async invalidatePending(email: string, purpose: OtpPurpose): Promise<void> {
    await query(
      `UPDATE email_otps
       SET consumed_at = NOW()
       WHERE LOWER(email) = LOWER($1) AND purpose = $2 AND consumed_at IS NULL`,
      [email, purpose],
    );
  },

  async create(input: {
    userId: string;
    email: string;
    otpHash: string;
    purpose: OtpPurpose;
    expiresMinutes: number;
  }): Promise<OtpRecord> {
    const { rows } = await query<OtpRecord>(
      `INSERT INTO email_otps (user_id, email, otp_hash, purpose, expires_at)
       VALUES ($1, LOWER($2), $3, $4, NOW() + ($5 || ' minutes')::interval)
       RETURNING *`,
      [input.userId, input.email, input.otpHash, input.purpose, String(input.expiresMinutes)],
    );
    return rows[0];
  },

  async findLatestActive(email: string, purpose: OtpPurpose): Promise<OtpRecord | null> {
    const { rows } = await query<OtpRecord>(
      `SELECT * FROM email_otps
       WHERE LOWER(email) = LOWER($1)
         AND purpose = $2
         AND consumed_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1`,
      [email, purpose],
    );
    return rows[0] ?? null;
  },

  async findLatestByEmailAndPurpose(email: string, purpose: OtpPurpose): Promise<OtpRecord | null> {
    const { rows } = await query<OtpRecord>(
      `SELECT * FROM email_otps
       WHERE LOWER(email) = LOWER($1)
         AND purpose = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [email, purpose],
    );
    return rows[0] ?? null;
  },

  async incrementAttempts(id: string): Promise<void> {
    await query("UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1", [id]);
  },

  async markConsumed(id: string): Promise<void> {
    await query("UPDATE email_otps SET consumed_at = NOW() WHERE id = $1", [id]);
  },
};
