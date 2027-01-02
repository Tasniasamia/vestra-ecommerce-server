import { withTransaction } from "../../config/db";
import {
  DepartmentModel,
  type DepartmentRecord,
} from "../../models/hrm/department.model";
import { HrmAuditService } from "./audit.service";
import { isUniqueViolation } from "./helpers";
import { AppError } from "../../utils/AppError";
import type {
  CreateDepartmentInput,
  UpdateDepartmentInput,
} from "../../validators/hrm.validator";

interface Actor {
  userId: string;
  email: string;
  employeeId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

function actorAudit(actor: Actor) {
  return {
    actorUserId: actor.userId,
    actorEmployeeId: actor.employeeId ?? null,
    actorEmail: actor.email,
    ipAddress: actor.ipAddress ?? null,
    userAgent: actor.userAgent ?? null,
  };
}

export const HrmDepartmentService = {
  async list(includeInactive = false): Promise<DepartmentRecord[]> {
    return DepartmentModel.list(includeInactive);
  },

  async listPaginated(filters: {
    include_inactive?: boolean;
    is_active?: boolean;
    search?: string;
    page?: number;
    limit?: number;
    sort_by?: string;
    sort_dir?: "asc" | "desc";
  }): Promise<{ departments: DepartmentRecord[]; total: number }> {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(100, Math.max(1, filters.limit ?? 100));
    return DepartmentModel.listPaginated({
      search: filters.search,
      isActive: filters.is_active,
      includeInactive: Boolean(filters.include_inactive),
      page,
      limit,
      sortBy: filters.sort_by,
      sortDir: filters.sort_dir,
    });
  },

  async create(input: CreateDepartmentInput, actor: Actor) {
    const name = input.name.trim();
    return withTransaction(async (client) => {
      const duplicate = await DepartmentModel.findByName(name, client);
      if (duplicate) {
        throw new AppError("A department with this name already exists.", 409);
      }
      try {
        const created = await DepartmentModel.create(client, {
          name,
          description: input.description?.trim() || null,
          isActive: input.is_active ?? true,
          createdBy: actor.userId,
        });
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "department.created",
            entityType: "department",
            entityId: created.id,
            newValues: created,
          },
          client,
        );
        return created;
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new AppError("A department with this name already exists.", 409);
        }
        throw err;
      }
    });
  },

  async update(id: string, input: UpdateDepartmentInput, actor: Actor) {
    return withTransaction(async (client) => {
      const existing = await DepartmentModel.findById(id, client);
      if (!existing) throw new AppError("Department not found.", 404);

      if (input.name !== undefined) {
        const nextName = input.name.trim();
        if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
          const duplicate = await DepartmentModel.findByName(nextName, client);
          if (duplicate && duplicate.id !== id) {
            throw new AppError("A department with this name already exists.", 409);
          }
        }
      }

      let updated: DepartmentRecord | null;
      try {
        updated = await DepartmentModel.update(client, id, {
          name: input.name !== undefined ? input.name.trim() : undefined,
          description:
            input.description !== undefined
              ? input.description?.trim() || null
              : undefined,
          isActive: input.is_active,
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new AppError("A department with this name already exists.", 409);
        }
        throw err;
      }
      if (!updated) throw new AppError("Department not found.", 404);

      let renamedEmployees = 0;
      if (input.name !== undefined && input.name.trim() !== existing.name) {
        renamedEmployees = await DepartmentModel.renameEmployeeDepartment(
          client,
          existing.name,
          updated.name,
        );
      }

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "department.updated",
          entityType: "department",
          entityId: id,
          oldValues: existing,
          newValues: updated,
          metadata: { renamed_employees: renamedEmployees },
        },
        client,
      );
      return { ...updated, employee_count: existing.employee_count ?? 0 };
    });
  },

  async remove(id: string, actor: Actor) {
    return withTransaction(async (client) => {
      const existing = await DepartmentModel.findById(id, client);
      if (!existing) throw new AppError("Department not found.", 404);
      const employeeCount = Number(existing.employee_count ?? 0);
      if (employeeCount > 0) {
        throw new AppError(
          `Cannot delete this department because ${employeeCount} employee(s) are assigned to it. Reassign them first or deactivate the department.`,
          409,
        );
      }
      await DepartmentModel.delete(client, id);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "department.deleted",
          entityType: "department",
          entityId: id,
          oldValues: existing,
        },
        client,
      );
      return { id };
    });
  },
};
