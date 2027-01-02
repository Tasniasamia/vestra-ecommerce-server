import type { PoolClient } from "pg";
import { query, runQuery } from "../../config/db";

export interface DepartmentRecord {
  id: string;
  name: string;
  description: string | null;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  employee_count?: number;
}

export const DepartmentModel = {
  async list(includeInactive = false): Promise<DepartmentRecord[]> {
    const { rows } = await query<DepartmentRecord>(
      `SELECT d.*,
              (SELECT COUNT(*)::int FROM employees e WHERE LOWER(TRIM(e.department)) = LOWER(TRIM(d.name))) AS employee_count
       FROM departments d
       ${includeInactive ? "" : "WHERE d.is_active = TRUE"}
       ORDER BY d.name ASC`,
    );
    return rows;
  },

  async listPaginated(filters: {
    search?: string;
    isActive?: boolean;
    includeInactive?: boolean;
    page: number;
    limit: number;
    sortBy?: string;
    sortDir?: "asc" | "desc";
  }): Promise<{ departments: DepartmentRecord[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (typeof filters.isActive === "boolean") {
      conditions.push(`d.is_active = $${idx++}`);
      values.push(filters.isActive);
    } else if (!filters.includeInactive) {
      conditions.push("d.is_active = TRUE");
    }
    if (filters.search?.trim()) {
      conditions.push(`(d.name ILIKE $${idx} OR COALESCE(d.description, '') ILIKE $${idx})`);
      values.push(`%${filters.search.trim()}%`);
      idx += 1;
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const sortMap: Record<string, string> = {
      name: "d.name",
      created_at: "d.created_at",
      updated_at: "d.updated_at",
      employee_count: "employee_count",
    };
    const sortCol = sortMap[filters.sortBy ?? "name"] ?? "d.name";
    const dir = filters.sortDir === "desc" ? "DESC" : "ASC";
    const offset = (filters.page - 1) * filters.limit;
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM departments d ${where}`, values),
      query<DepartmentRecord>(
        `SELECT d.*,
                (SELECT COUNT(*)::int FROM employees e WHERE LOWER(TRIM(e.department)) = LOWER(TRIM(d.name))) AS employee_count
         FROM departments d
         ${where}
         ORDER BY ${sortCol} ${dir}, d.name ASC
         LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, filters.limit, offset],
      ),
    ]);
    return { departments: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async findById(id: string, client?: PoolClient): Promise<DepartmentRecord | null> {
    const { rows } = await runQuery<DepartmentRecord>(
      client,
      `SELECT d.*,
              (SELECT COUNT(*)::int FROM employees e WHERE LOWER(TRIM(e.department)) = LOWER(TRIM(d.name))) AS employee_count
       FROM departments d WHERE d.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async findByName(name: string, client?: PoolClient): Promise<DepartmentRecord | null> {
    const { rows } = await runQuery<DepartmentRecord>(
      client,
      "SELECT * FROM departments WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1",
      [name],
    );
    return rows[0] ?? null;
  },

  async create(
    client: PoolClient,
    input: { name: string; description: string | null; isActive: boolean; createdBy: string },
  ): Promise<DepartmentRecord> {
    const { rows } = await client.query<DepartmentRecord>(
      `INSERT INTO departments (name, description, is_active, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [input.name, input.description, input.isActive, input.createdBy],
    );
    return rows[0];
  },

  async update(
    client: PoolClient,
    id: string,
    input: { name?: string; description?: string | null; isActive?: boolean },
  ): Promise<DepartmentRecord | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (input.name !== undefined) {
      sets.push(`name = $${idx++}`);
      values.push(input.name);
    }
    if (input.description !== undefined) {
      sets.push(`description = $${idx++}`);
      values.push(input.description);
    }
    if (input.isActive !== undefined) {
      sets.push(`is_active = $${idx++}`);
      values.push(input.isActive);
    }
    if (sets.length === 0) return this.findById(id, client);
    sets.push("updated_at = NOW()");
    values.push(id);
    const { rows } = await client.query<DepartmentRecord>(
      `UPDATE departments SET ${sets.join(", ")} WHERE id = $${idx} RETURNING *`,
      values,
    );
    return rows[0] ?? null;
  },

  async delete(client: PoolClient, id: string): Promise<boolean> {
    const res = await client.query("DELETE FROM departments WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },

  /** Rename the free-text department stored on employee records. */
  async renameEmployeeDepartment(
    client: PoolClient,
    oldName: string,
    newName: string,
  ): Promise<number> {
    const res = await client.query(
      `UPDATE employees SET department = $2, updated_at = NOW()
       WHERE LOWER(TRIM(department)) = LOWER(TRIM($1))`,
      [oldName, newName],
    );
    return res.rowCount ?? 0;
  },
};
