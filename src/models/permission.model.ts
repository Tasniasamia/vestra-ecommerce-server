import { query } from "../config/db";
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
};
