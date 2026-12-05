import { query } from "../config/db";
import type { SafeUser, UserRecord, UserRole } from "../types";

export function toSafeUser(u: UserRecord): SafeUser {
  return {
    id: u.id,
    full_name: u.full_name,
    email: u.email,
    phone: u.phone,
    avatar_url: u.avatar_url,
    role: u.role,
    is_verified: u.is_verified,
    two_factor_enabled: u.two_factor_enabled,
    is_active: u.is_active,
    last_login_at: u.last_login_at,
    created_at: u.created_at,
  };
}

export const UserModel = {
  async findByEmail(email: string): Promise<UserRecord | null> {
    const { rows } = await query<UserRecord>(
      "SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [email],
    );
    return rows[0] ?? null;
  },

  async findById(id: string): Promise<UserRecord | null> {
    const { rows } = await query<UserRecord>("SELECT * FROM users WHERE id = $1 LIMIT 1", [id]);
    return rows[0] ?? null;
  },

  async create(input: {
    fullName: string;
    email: string;
    passwordHash: string;
    phone?: string;
    role?: UserRole;
  }): Promise<UserRecord> {
    const { rows } = await query<UserRecord>(
      `INSERT INTO users (full_name, email, password_hash, phone, role)
       VALUES ($1, LOWER($2), $3, $4, $5)
       RETURNING *`,
      [input.fullName, input.email, input.passwordHash, input.phone ?? null, input.role ?? "customer"],
    );
    return rows[0];
  },

  async markVerified(userId: string): Promise<UserRecord> {
    const { rows } = await query<UserRecord>(
      `UPDATE users
       SET is_verified = TRUE, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [userId],
    );
    return rows[0];
  },

  async updateLastLogin(userId: string): Promise<void> {
    await query("UPDATE users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1", [
      userId,
    ]);
  },

  async updatePassword(userId: string, passwordHash: string): Promise<void> {
    await query(
      "UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1",
      [userId, passwordHash],
    );
  },

  async setTwoFactor(userId: string, enabled: boolean): Promise<UserRecord> {
    const { rows } = await query<UserRecord>(
      `UPDATE users
       SET two_factor_enabled = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [userId, enabled],
    );
    return rows[0];
  },
};
