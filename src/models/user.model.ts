import type { PoolClient } from "pg";
import { query, runQuery } from "../config/db";
import { AppError } from "../utils/AppError";
import type { SafeUser, UserRecord, UserRole } from "../types";

export function toSafeUser(u: UserRecord): SafeUser {
  return {
    id: u.id,
    full_name: u.full_name,
    email: u.email,
    phone: u.phone,
    avatar_url: u.avatar_url,
    address: u.address ?? null,
    city: u.city ?? null,
    state: u.state ?? null,
    zip_code: u.zip_code ?? null,
    country: u.country ?? null,
    role: u.role,
    is_verified: u.is_verified,
    two_factor_enabled: u.two_factor_enabled,
    is_active: u.is_active,
    last_login_at: u.last_login_at,
    created_at: u.created_at,
    updated_at: u.updated_at,
  };
}

export const UserModel = {
  async ensureProfileColumns(): Promise<void> {
    await query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS address TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS city VARCHAR(120);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS state VARCHAR(120);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS zip_code VARCHAR(32);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS country VARCHAR(120);
    `);
  },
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

  async create(
    input: {
      fullName: string;
      email: string;
      passwordHash: string;
      phone?: string;
      role?: UserRole;
    },
    client?: PoolClient,
  ): Promise<UserRecord> {
    const { rows } = await runQuery<UserRecord>(
      client,
      `INSERT INTO users (full_name, email, password_hash, phone, role)
       VALUES ($1, LOWER($2), $3, $4, $5)
       RETURNING *`,
      [input.fullName, input.email, input.passwordHash, input.phone ?? null, input.role ?? "customer"],
    );
    return rows[0];
  },

  async markVerified(userId: string, client?: PoolClient): Promise<UserRecord> {
    const { rows } = await runQuery<UserRecord>(
      client,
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

  async updateProfile(
    userId: string,
    input: {
      fullName?: string;
      phone?: string | null;
      avatarUrl?: string | null;
      address?: string | null;
      city?: string | null;
      state?: string | null;
      zipCode?: string | null;
      country?: string | null;
    },
  ): Promise<UserRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [userId];
    let idx = 2;

    if (input.fullName !== undefined) {
      fields.push(`full_name = $${idx++}`);
      values.push(input.fullName);
    }
    if (input.phone !== undefined) {
      fields.push(`phone = $${idx++}`);
      values.push(input.phone);
    }
    if (input.avatarUrl !== undefined) {
      fields.push(`avatar_url = $${idx++}`);
      values.push(input.avatarUrl);
    }
    if (input.address !== undefined) {
      fields.push(`address = $${idx++}`);
      values.push(input.address);
    }
    if (input.city !== undefined) {
      fields.push(`city = $${idx++}`);
      values.push(input.city);
    }
    if (input.state !== undefined) {
      fields.push(`state = $${idx++}`);
      values.push(input.state);
    }
    if (input.zipCode !== undefined) {
      fields.push(`zip_code = $${idx++}`);
      values.push(input.zipCode);
    }
    if (input.country !== undefined) {
      fields.push(`country = $${idx++}`);
      values.push(input.country);
    }

    if (fields.length === 0) {
      return this.findById(userId);
    }

    fields.push("updated_at = NOW()");
    const { rows } = await query<UserRecord>(
      `UPDATE users SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ?? null;
  },

  async listAll(filters: {
    role?: UserRole;
    search?: string;
    is_verified?: boolean;
    is_active?: boolean;
    sort_by?: string;
    sort_dir?: "asc" | "desc";
    page: number;
    limit: number;
  }): Promise<{ users: UserRecord[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (filters.role) {
      conditions.push(`role = $${idx++}`);
      values.push(filters.role);
    }
    if (typeof filters.is_verified === "boolean") {
      conditions.push(`is_verified = $${idx++}`);
      values.push(filters.is_verified);
    }
    if (typeof filters.is_active === "boolean") {
      conditions.push(`is_active = $${idx++}`);
      values.push(filters.is_active);
    }
    if (filters.search?.trim()) {
      conditions.push(
        `(LOWER(full_name) LIKE LOWER($${idx}) OR LOWER(email) LIKE LOWER($${idx}) OR COALESCE(phone, '') LIKE $${idx})`,
      );
      values.push(`%${filters.search.trim()}%`);
      idx++;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (filters.page - 1) * filters.limit;
    const sortMap: Record<string, string> = {
      created_at: "created_at",
      updated_at: "updated_at",
      full_name: "full_name",
      email: "email",
      role: "role",
      last_login_at: "last_login_at",
      is_active: "is_active",
      is_verified: "is_verified",
    };
    const sortCol = sortMap[filters.sort_by ?? "created_at"] ?? "created_at";
    const sortDir = filters.sort_dir === "asc" ? "ASC" : "DESC";

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM users ${where}`,
      values,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);

    const { rows } = await query<UserRecord>(
      `SELECT * FROM users ${where}
       ORDER BY ${sortCol} ${sortDir} NULLS LAST, id ASC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...values, filters.limit, offset],
    );

    return { users: rows, total };
  },

  async updateByAdmin(
    userId: string,
    input: {
      fullName?: string;
      phone?: string | null;
      avatarUrl?: string | null;
      role?: UserRole;
      isActive?: boolean;
      isVerified?: boolean;
    },
  ): Promise<UserRecord | null> {
    if (input.role !== undefined) {
      const linked = await query("SELECT 1 FROM employees WHERE user_id = $1 LIMIT 1", [userId]);
      if (linked.rowCount && input.role !== "employee") {
        throw new AppError(
          "This account is linked to an employee profile and must keep the employee role. Update the employee record or remove it first.",
          409,
        );
      }
      if (!linked.rowCount && input.role === "employee") {
        throw new AppError(
          "Use HRM employee setup to create an employee profile before assigning the employee role.",
          400,
        );
      }
    }
    const fields: string[] = [];
    const values: unknown[] = [userId];
    let idx = 2;

    if (input.fullName !== undefined) {
      fields.push(`full_name = $${idx++}`);
      values.push(input.fullName);
    }
    if (input.phone !== undefined) {
      fields.push(`phone = $${idx++}`);
      values.push(input.phone);
    }
    if (input.avatarUrl !== undefined) {
      fields.push(`avatar_url = $${idx++}`);
      values.push(input.avatarUrl);
    }
    if (input.role !== undefined) {
      fields.push(`role = $${idx++}`);
      values.push(input.role);
    }
    if (input.isActive !== undefined) {
      fields.push(`is_active = $${idx++}`);
      values.push(input.isActive);
    }
    if (input.isVerified !== undefined) {
      fields.push(`is_verified = $${idx++}`);
      values.push(input.isVerified);
    }

    if (fields.length === 0) {
      return this.findById(userId);
    }

    fields.push("updated_at = NOW()");
    const { rows } = await query<UserRecord>(
      `UPDATE users SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ?? null;
  },

  async deleteById(userId: string): Promise<boolean> {
    const linked = await query("SELECT 1 FROM employees WHERE user_id = $1 LIMIT 1", [userId]);
    if (linked.rowCount) {
      throw new AppError(
        "This account is linked to an employee profile with protected HRM records and cannot be deleted. Remove the employee profile first or deactivate the account.",
        409,
      );
    }
    const result = await query("DELETE FROM users WHERE id = $1", [userId]);
    return (result.rowCount ?? 0) > 0;
  },
};
