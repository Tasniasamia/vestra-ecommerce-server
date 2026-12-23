import { query } from "../config/db";
import type { PoolClient } from "pg";
import type { PermissionAction, PermissionModule } from "../types";

export interface EmployeePermissionRow {
  module_key: PermissionModule;
  can_view: boolean;
  can_create: boolean;
  can_update: boolean;
  can_delete: boolean;
}

const ACTION_COLUMN: Record<PermissionAction, keyof EmployeePermissionRow> = {
  view: "can_view",
  create: "can_create",
  update: "can_update",
  delete: "can_delete",
};

export const PermissionModel = {
  async listByUser(userId: string): Promise<EmployeePermissionRow[]> {
    const { rows } = await query<EmployeePermissionRow>(
      `SELECT module_key, can_view, can_create, can_update, can_delete
       FROM employee_permissions
       WHERE user_id = $1
       ORDER BY module_key ASC`,
      [userId],
    );
    return rows;
  },

  async hasPermission(
    userId: string,
    moduleKey: PermissionModule,
    action: PermissionAction,
  ): Promise<boolean> {
    const col = ACTION_COLUMN[action];
    const { rows } = await query<{ allowed: boolean }>(
      `SELECT ${col} AS allowed
       FROM employee_permissions
       WHERE user_id = $1 AND module_key = $2
       LIMIT 1`,
      [userId, moduleKey],
    );
    return Boolean(rows[0]?.allowed);
  },

  async replaceForUser(
    client: PoolClient,
    input: {
      userId: string;
      grantedBy: string;
      permissions: Array<{
        module_key: PermissionModule;
        can_view: boolean;
        can_create: boolean;
        can_update: boolean;
        can_delete: boolean;
      }>;
    },
  ): Promise<void> {
    await client.query("DELETE FROM employee_permissions WHERE user_id = $1", [input.userId]);
    for (const perm of input.permissions) {
      if (!perm.can_view && !perm.can_create && !perm.can_update && !perm.can_delete) continue;
      await client.query(
        `INSERT INTO employee_permissions
           (user_id, module_key, can_view, can_create, can_update, can_delete, granted_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          input.userId,
          perm.module_key,
          perm.can_view,
          perm.can_create,
          perm.can_update,
          perm.can_delete,
          input.grantedBy,
        ],
      );
    }
  },
};
