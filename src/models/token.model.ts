import { query } from "../config/db";

export interface RefreshTokenRecord {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  revoked_at: string | null;
}

export const TokenModel = {
  async save(input: {
    userId: string;
    tokenHash: string;
    userAgent?: string;
    ipAddress?: string;
    expiresDays?: number;
  }): Promise<void> {
    await query(
      `INSERT INTO refresh_tokens (user_id, token_hash, user_agent, ip_address, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + ($5 || ' days')::interval)`,
      [
        input.userId,
        input.tokenHash,
        input.userAgent ?? null,
        input.ipAddress ?? null,
        String(input.expiresDays ?? 7),
      ],
    );
  },

  async findValid(tokenHash: string): Promise<RefreshTokenRecord | null> {
    const { rows } = await query<RefreshTokenRecord>(
      `SELECT * FROM refresh_tokens
       WHERE token_hash = $1
         AND revoked_at IS NULL
         AND expires_at > NOW()
       LIMIT 1`,
      [tokenHash],
    );
    return rows[0] ?? null;
  },

  async revoke(tokenHash: string): Promise<void> {
    await query("UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1", [tokenHash]);
  },

  async revokeAllForUser(userId: string): Promise<void> {
    await query(
      "UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL",
      [userId],
    );
  },
};
