import type { PoolClient } from "pg";
import { pool, query, runQuery, withTransaction } from "../../config/db";
import { HrmEmployeeModel, grossSalaryFromRevision, type SalaryRevisionRecord } from "../../models/hrm/employee.model";
import { CurrencyModel } from "../../models/currency.model";
import { PermissionModel, type EmployeePermissionRow } from "../../models/permission.model";
import { TokenModel } from "../../models/token.model";
import { HrmAuditService } from "./audit.service";
import { HrmNotificationService } from "./notification.service";
import { frontendUrl, isForeignKeyViolation, isUniqueViolation } from "./helpers";
import type {
  CreateEmployeeInput,
  ReplacePermissionsInput,
  SalaryRevisionInput,
  UpdateEmployeeInput,
} from "../../validators/hrm.validator";
import type { HrmEmployeeRecord, PermissionModule, UserRecord } from "../../types";
import { AppError } from "../../utils/AppError";
import { hashPassword } from "../../utils/crypto";
import { formatTimeForDb, todayDhaka } from "../../utils/hrm-date";
import { HrmWorkforceModel, type ShiftRecord } from "../../models/hrm/workforce.model";
import { buildWorkConfigFromEmployee } from "./schedule-resolver";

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

/** Keep the department directory in sync with free-text assignment. */
async function ensureDepartmentExists(client: PoolClient, name: string | null | undefined) {
  const trimmed = name?.trim();
  if (!trimmed) return;
  await client.query(
    `INSERT INTO departments (name) VALUES ($1)
     ON CONFLICT (name) DO NOTHING`,
    [trimmed],
  );
}

function normalizeWorkingDaysInput(value: number[] | null | undefined): number[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const cleaned = Array.from(new Set(value)).sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeWeekendDaysInput(value: number[] | null | undefined): number[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const cleaned = Array.from(new Set(value)).sort((a, b) => a - b);
  if (cleaned.length > 2) {
    throw new AppError("Select at most 2 weekend days.", 400);
  }
  return cleaned.length > 0 ? cleaned : null;
}

function assertWeekendDisjoint(
  workingDays: number[] | null,
  weekendDays: number[] | null,
  message = "Weekend days cannot overlap with standard working days.",
) {
  if (!workingDays || !weekendDays) return;
  if (weekendDays.some((day) => workingDays.includes(day))) {
    throw new AppError(message, 400);
  }
}

function toCents(value: unknown): number {
  return Math.round(Number(value ?? 0) * 100);
}

async function comparableGross(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
): Promise<number> {
  const fromCode = String(fromCurrency || "BDT").toUpperCase();
  const toCode = String(toCurrency || "BDT").toUpperCase();
  if (fromCode === toCode) return amount;
  const [fromCur, toCur] = await Promise.all([
    CurrencyModel.findByCode(fromCode),
    CurrencyModel.findByCode(toCode),
  ]);
  if (!fromCur || !toCur || !(Number(fromCur.rate_to_bdt) > 0) || !(Number(toCur.rate_to_bdt) > 0)) {
    throw new AppError(
      "Currency conversion rate is unavailable for comparing salary changes.",
      400,
    );
  }
  return Math.round(((amount * Number(fromCur.rate_to_bdt)) / Number(toCur.rate_to_bdt) + Number.EPSILON) * 100) / 100;
}

interface ScheduleValidationInput {
  assignedShiftId: string | null;
  workingDays: number[] | null;
  weekendDays: number[] | null;
  scheduleStartTime: string | null;
  scheduleEndTime: string | null;
  scheduleBreakMinutes: number | null;
  scheduleCrossesMidnight: boolean | null;
}

async function validateWorkConfig(
  client: PoolClient,
  employeeLike: {
    id?: string;
    employment_type?: string;
    assigned_shift_id?: string | null;
    working_days?: number[] | null;
    weekend_days?: number[] | null;
    schedule_start_time?: string | null;
    schedule_end_time?: string | null;
    schedule_break_minutes?: number | null;
    schedule_crosses_midnight?: boolean | null;
    schedule_custom_enabled?: boolean;
  },
  options: { assignShiftChanged?: boolean; previousShiftId?: string | null } = {},
): Promise<{ shift: ShiftRecord | null }> {
  let shift: ShiftRecord | null = null;
  if (employeeLike.assigned_shift_id) {
    shift = await HrmWorkforceModel.findShiftById(employeeLike.assigned_shift_id, client);
    if (!shift) throw new AppError("Selected shift was not found.", 404);
    const isNewAssignment =
      options.assignShiftChanged && employeeLike.assigned_shift_id !== options.previousShiftId;
    if (isNewAssignment && !shift.is_active) {
      throw new AppError("Selected shift is inactive.", 400);
    }
  }

  const customEnabled = Boolean(employeeLike.schedule_custom_enabled);
  const hasCustomStart = customEnabled && Boolean(employeeLike.schedule_start_time);
  const hasCustomEnd = customEnabled && Boolean(employeeLike.schedule_end_time);
  if (customEnabled && (!hasCustomStart || !hasCustomEnd)) {
    throw new AppError(
      "Custom schedule time is enabled, so both custom start time and custom end time are required.",
      400,
    );
  }
  const needsSchedule = Boolean(employeeLike.working_days && employeeLike.working_days.length > 0);
  if (needsSchedule && !shift && !(hasCustomStart && hasCustomEnd)) {
    throw new AppError(
      "Assign a shift template or enable custom schedule time with start and end times for the selected working days.",
      400,
    );
  }

  // Validates effective times/break (throws when break >= shift span etc.).
  const config = buildWorkConfigFromEmployee(
    {
      id: employeeLike.id ?? "",
      user_id: "",
      employee_code: null,
      department: null,
      designation: null,
      salary: null,
      joined_at: null,
      status: "active",
      manager_id: null,
      employment_type: employeeLike.employment_type ?? "full_time",
      assigned_shift_id: employeeLike.assigned_shift_id ?? null,
      working_days: employeeLike.working_days ?? null,
      weekend_days: employeeLike.weekend_days ?? null,
      schedule_start_time: hasCustomStart ? employeeLike.schedule_start_time ?? null : null,
      schedule_end_time: hasCustomEnd ? employeeLike.schedule_end_time ?? null : null,
      schedule_break_minutes: customEnabled ? employeeLike.schedule_break_minutes ?? null : null,
      schedule_crosses_midnight: customEnabled ? employeeLike.schedule_crosses_midnight ?? null : null,
      schedule_custom_enabled: customEnabled,
      work_location: null,
      present_address: null,
      termination_date: null,
      created_by: null,
      updated_by: null,
      created_at: "",
      updated_at: "",
    },
    shift,
  );
  if (needsSchedule && (!config.shift.startTime || !config.shift.endTime)) {
    throw new AppError(
      "Working days require a valid shift schedule (shift template or custom start/end times).",
      400,
    );
  }
  return { shift };
}

export function mapPermissionRows(rows: EmployeePermissionRow[]): Array<{
  module_key: PermissionModule;
  can_view: boolean;
  can_create: boolean;
  can_update: boolean;
  can_delete: boolean;
}> {
  return rows.map((row) => ({
    module_key: row.module_key,
    can_view: row.can_view,
    can_create: row.can_create,
    can_update: row.can_update,
    can_delete: row.can_delete,
  }));
}

export const HrmEmployeeService = {
  async list(filters: {
    page: number;
    limit: number;
    search?: string;
    status?: string;
    department?: string;
    sort_by?: string;
    sort_dir?: "asc" | "desc";
  }) {
    let sortBy: string | undefined;
    if (filters.sort_by) {
      sortBy =
        filters.sort_by === "full_name" || filters.sort_by === "email"
          ? `u.${filters.sort_by}`
          : `e.${filters.sort_by}`;
    }
    return HrmEmployeeModel.list({
      page: filters.page,
      limit: filters.limit,
      search: filters.search,
      status: filters.status,
      department: filters.department,
      sortBy,
      sortDir: filters.sort_dir,
    });
  },

  async listDirectory() {
    return HrmEmployeeModel.listSimpleActive();
  },

  /** Generate a unique candidate employee code for the create form. */
  async previewEmployeeCode(): Promise<string> {
    return HrmEmployeeModel.generateEmployeeCode(pool);
  },

  async getDetail(id: string) {
    const employee = await HrmEmployeeModel.findByIdWithUser(id);
    if (!employee) throw new AppError("Employee not found.", 404);
    const { revisions } = await HrmEmployeeModel.listSalaryRevisions(id);
    const permissions = mapPermissionRows(await PermissionModel.listByUser(String(employee.user_id)));
    const shift: ShiftRecord | null =
      employee.assigned_shift_id && employee.assigned_shift_start_time
        ? {
            id: String(employee.assigned_shift_id),
            name: String(employee.assigned_shift_name ?? "Assigned shift"),
            start_time: String(employee.assigned_shift_start_time),
            end_time: String(employee.assigned_shift_end_time ?? ""),
            crosses_midnight: Boolean(employee.assigned_shift_crosses_midnight),
            break_minutes: Number(employee.assigned_shift_break_minutes ?? 0),
            grace_late_minutes: 0,
            grace_early_minutes: 0,
            is_active: true,
            created_by: null,
            created_at: "",
            updated_at: "",
          }
        : null;
    const workConfig = buildWorkConfigFromEmployee(
      {
        id: String(employee.id),
        user_id: String(employee.user_id),
        employee_code: (employee.employee_code as string | null) ?? null,
        department: (employee.department as string | null) ?? null,
        designation: (employee.designation as string | null) ?? null,
        salary: (employee.salary as string | number | null) ?? null,
        joined_at: (employee.joined_at as string | null) ?? null,
        status: (employee.status as HrmEmployeeRecord["status"]) ?? "active",
        manager_id: (employee.manager_id as string | null) ?? null,
        employment_type: String(employee.employment_type ?? "full_time"),
        assigned_shift_id: (employee.assigned_shift_id as string | null) ?? null,
        working_days: (employee.working_days as number[] | null) ?? null,
        weekend_days: (employee.weekend_days as number[] | null) ?? null,
        schedule_start_time: (employee.schedule_start_time as string | null) ?? null,
        schedule_end_time: (employee.schedule_end_time as string | null) ?? null,
        schedule_break_minutes: (employee.schedule_break_minutes as number | null) ?? null,
        schedule_crosses_midnight: (employee.schedule_crosses_midnight as boolean | null) ?? null,
        schedule_custom_enabled: Boolean(employee.schedule_custom_enabled),
        work_location: (employee.work_location as string | null) ?? null,
        present_address: (employee.present_address as string | null) ?? null,
        termination_date: (employee.termination_date as string | null) ?? null,
        created_by: null,
        updated_by: null,
        created_at: "",
        updated_at: "",
      },
      shift,
    );
    return {
      employee,
      salary_history: revisions,
      permissions,
      work_config: {
        employment_type: workConfig.employmentType,
        working_days: workConfig.workingDays,
        weekend_days: workConfig.weekendDays,
        effective_shift: workConfig.shift,
      },
    };
  },

  async create(input: CreateEmployeeInput, actor: Actor) {
    let roleChangedUserId: string | null = null;
    let createdUserId = "";
    let employeeId = "";

    try {
      await withTransaction(async (client) => {
        let user: UserRecord;
        if (input.user_id) {
          const existingUserResult = await client.query<UserRecord>(
            "SELECT * FROM users WHERE id = $1 FOR UPDATE",
            [input.user_id],
          );
          user = existingUserResult.rows[0];
          if (!user) throw new AppError("Selected user was not found.", 404);
          const existingEmployee = await client.query(
            "SELECT 1 FROM employees WHERE user_id = $1 LIMIT 1",
            [user.id],
          );
          if (existingEmployee.rowCount) {
            throw new AppError("This user already has an employee profile.", 409);
          }
          if (user.role === "admin") {
            throw new AppError("Admin accounts cannot be converted to employee accounts.", 400);
          }
          if (user.role !== "employee") {
            const updated = await client.query<UserRecord>(
              "UPDATE users SET role = 'employee', updated_at = NOW() WHERE id = $1 RETURNING *",
              [user.id],
            );
            user = updated.rows[0];
            roleChangedUserId = user.id;
          }
        } else {
          const existingEmail = await client.query<{ id: string }>(
            "SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
            [input.email!],
          );
          if (existingEmail.rows[0]) {
            throw new AppError(
              "An account with this email already exists. Promote that user instead of creating a duplicate.",
              409,
            );
          }
          const passwordHash = await hashPassword(input.password!);
          // Admin-created employee accounts start unverified: first login
          // triggers email OTP verification before a session is issued.
          const createdUser = await client.query<UserRecord>(
            `INSERT INTO users (full_name, email, password_hash, phone, role, is_verified, is_active)
             VALUES ($1, LOWER($2), $3, $4, 'employee', FALSE, TRUE)
             RETURNING *`,
            [input.full_name!, input.email!, passwordHash, input.phone ?? null],
          );
          user = createdUser.rows[0];
          createdUserId = user.id;
        }

        const workingDays = normalizeWorkingDaysInput(input.working_days) ?? null;
        const weekendDays = normalizeWeekendDaysInput(input.weekend_days) ?? null;
        assertWeekendDisjoint(workingDays, weekendDays);
        const customEnabled = Boolean(input.schedule_custom_enabled);
        const scheduleStartTime =
          customEnabled && input.schedule_start_time
            ? formatTimeForDb(input.schedule_start_time)
            : null;
        const scheduleEndTime =
          customEnabled && input.schedule_end_time
            ? formatTimeForDb(input.schedule_end_time)
            : null;
        const scheduleBreakMinutes = customEnabled
          ? input.schedule_break_minutes !== undefined && input.schedule_break_minutes !== null
            ? input.schedule_break_minutes
            : 0
          : null;
        let scheduleCrossesMidnight: boolean | null = null;
        if (customEnabled) {
          scheduleCrossesMidnight =
            input.schedule_crosses_midnight !== undefined &&
            input.schedule_crosses_midnight !== null
              ? input.schedule_crosses_midnight
              : Boolean(
                  scheduleStartTime &&
                    scheduleEndTime &&
                    scheduleEndTime.slice(0, 5) <= scheduleStartTime.slice(0, 5),
                );
        }
        await validateWorkConfig(
          client,
          {
            employment_type: input.employment_type ?? "full_time",
            assigned_shift_id: input.assigned_shift_id ?? null,
            working_days: workingDays,
            weekend_days: weekendDays,
            schedule_start_time: scheduleStartTime,
            schedule_end_time: scheduleEndTime,
            schedule_break_minutes: scheduleBreakMinutes,
            schedule_crosses_midnight: scheduleCrossesMidnight,
            schedule_custom_enabled: customEnabled,
          },
          { assignShiftChanged: Boolean(input.assigned_shift_id), previousShiftId: null },
        );

        const employeeCode = input.employee_code?.trim() || (await HrmEmployeeModel.generateEmployeeCode(client));

        const hasBreakdown =
          input.basic_salary !== undefined ||
          input.house_rent_allowance !== undefined ||
          input.medical_allowance !== undefined ||
          input.transport_allowance !== undefined ||
          input.other_allowances !== undefined;

        const basicSalary = hasBreakdown ? Number(input.basic_salary ?? 0) : Number(input.salary ?? 0);
        const houseRent = hasBreakdown ? Number(input.house_rent_allowance ?? 0) : 0;
        const medical = hasBreakdown ? Number(input.medical_allowance ?? 0) : 0;
        const transport = hasBreakdown ? Number(input.transport_allowance ?? 0) : 0;
        const other = hasBreakdown ? Number(input.other_allowances ?? 0) : 0;
        const grossSalary =
          Math.round((basicSalary + houseRent + medical + transport + other + Number.EPSILON) * 100) / 100;

        let employee: HrmEmployeeRecord;
        try {
          employee = await HrmEmployeeModel.createWithClient(client, {
            userId: user.id,
            employeeCode,
            department: input.department ?? null,
            designation: input.designation ?? null,
            salary: grossSalary,
            joinedAt: input.joined_at ?? null,
            status: input.status ?? "active",
            terminationDate:
              input.status === "terminated" ? (input.joined_at ?? todayDhaka()) : null,
            managerId: null,
            employmentType: input.employment_type ?? "full_time",
            workLocation: input.work_location ?? null,
            presentAddress: input.present_address ?? null,
            assignedShiftId: input.assigned_shift_id ?? null,
            workingDays,
            weekendDays,
            scheduleStartTime,
            scheduleEndTime,
            scheduleBreakMinutes,
            scheduleCrossesMidnight: scheduleCrossesMidnight,
            scheduleCustomEnabled: customEnabled,
            createdBy: actor.userId,
          });
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new AppError("Employee code is already assigned to another employee.", 409);
          }
          throw err;
        }
        employeeId = employee.id;
        await ensureDepartmentExists(client, employee.department);

        await HrmEmployeeModel.insertSalaryRevision(client, {
          employeeId: employee.id,
          effectiveFrom: input.joined_at ?? employee.joined_at ?? todayDhaka(),
          basicSalary,
          houseRentAllowance: houseRent,
          medicalAllowance: medical,
          transportAllowance: transport,
          otherAllowances: other,
          currency: input.currency ?? "BDT",
          changeType: "initial",
          designation: input.designation ?? null,
          department: input.department ?? null,
          reason: "Initial salary structure",
          createdBy: actor.userId,
        });

        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "employee.created",
            entityType: "employee",
            entityId: employee.id,
            newValues: {
              user_id: user.id,
              employee_code: employee.employee_code,
              department: employee.department,
              designation: employee.designation,
              status: employee.status,
              gross_salary: grossSalary,
            },
            metadata: { created_new_user: Boolean(createdUserId), role_promoted: Boolean(roleChangedUserId) },
          },
          client,
        );
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError("Employee code or user is already in use.", 409);
      }
      throw err;
    }

    if (roleChangedUserId) {
      await TokenModel.revokeAllForUser(roleChangedUserId).catch(() => undefined);
    }

    const detail = await this.getDetail(employeeId);
    await HrmNotificationService.notifyUser({
      userId: createdUserId || roleChangedUserId || String(detail.employee.user_id),
      type: "hrm_employee_created",
      title: "Welcome to VESTRA",
      body: createdUserId
        ? "Your employee account and profile have been created. Sign in to access your employee dashboard."
        : "Your account now has an employee profile. Sign in again to access your employee dashboard.",
      link: "/employee",
      email: true,
      emailSubject: "Your VESTRA employee profile is ready",
      emailLines: [
        `Employee code: ${String(detail.employee.employee_code ?? "—")}`,
        `Department: ${String(detail.employee.department ?? "—")}`,
        `Designation: ${String(detail.employee.designation ?? "—")}`,
      ],
      emailActionUrl: frontendUrl("/login"),
      emailActionLabel: "Sign in",
    });

    return detail;
  },

  async update(id: string, input: UpdateEmployeeInput, actor: Actor) {
    const updated = await withTransaction(async (client) => {
      const existing = await HrmEmployeeModel.findById(id, client);
      if (!existing) throw new AppError("Employee not found.", 404);

      // Merge work configuration with existing values and validate the result.
      const mergedWorkingDays =
        input.working_days !== undefined
          ? normalizeWorkingDaysInput(input.working_days) ?? null
          : existing.working_days ?? null;
      const mergedWeekendDays =
        input.weekend_days !== undefined
          ? normalizeWeekendDaysInput(input.weekend_days) ?? null
          : existing.weekend_days ?? null;
      assertWeekendDisjoint(mergedWorkingDays, mergedWeekendDays);
      const mergedShiftId =
        input.assigned_shift_id !== undefined
          ? input.assigned_shift_id
          : existing.assigned_shift_id ?? null;
      const mergedCustomEnabled =
        input.schedule_custom_enabled !== undefined
          ? input.schedule_custom_enabled
          : Boolean(existing.schedule_custom_enabled);
      let mergedStart =
        input.schedule_start_time !== undefined
          ? input.schedule_start_time
            ? formatTimeForDb(input.schedule_start_time)
            : null
          : existing.schedule_start_time ?? null;
      let mergedEnd =
        input.schedule_end_time !== undefined
          ? input.schedule_end_time
            ? formatTimeForDb(input.schedule_end_time)
            : null
          : existing.schedule_end_time ?? null;
      let mergedBreak =
        input.schedule_break_minutes !== undefined
          ? input.schedule_break_minutes
          : existing.schedule_break_minutes ?? null;
      let mergedCrosses =
        input.schedule_crosses_midnight !== undefined
          ? input.schedule_crosses_midnight
          : existing.schedule_crosses_midnight ?? null;
      if (!mergedCustomEnabled) {
        // Custom timings are stored only while the opt-in flag is enabled.
        mergedStart = null;
        mergedEnd = null;
        mergedBreak = null;
        mergedCrosses = null;
      } else {
        if (mergedStart && mergedEnd) {
          const computedCross =
            mergedEnd.slice(0, 5) <= mergedStart.slice(0, 5);
          if (mergedCrosses === null || mergedCrosses === undefined) {
            mergedCrosses = computedCross;
          }
          if (mergedBreak === null || mergedBreak === undefined) {
            mergedBreak = 0;
          }
        }
      }
      const scheduleTouched =
        input.assigned_shift_id !== undefined ||
        input.working_days !== undefined ||
        input.weekend_days !== undefined ||
        input.schedule_start_time !== undefined ||
        input.schedule_end_time !== undefined ||
        input.schedule_break_minutes !== undefined ||
        input.schedule_crosses_midnight !== undefined ||
        input.schedule_custom_enabled !== undefined ||
        input.employment_type !== undefined;
      if (scheduleTouched || mergedShiftId || mergedWorkingDays) {
        await validateWorkConfig(
          client,
          {
            id,
            employment_type: input.employment_type ?? existing.employment_type,
            assigned_shift_id: mergedShiftId,
            working_days: mergedWorkingDays,
            weekend_days: mergedWeekendDays,
            schedule_start_time: mergedStart,
            schedule_end_time: mergedEnd,
            schedule_break_minutes: mergedBreak,
            schedule_crosses_midnight: mergedCrosses,
            schedule_custom_enabled: mergedCustomEnabled,
          },
          {
            assignShiftChanged: input.assigned_shift_id !== undefined,
            previousShiftId: existing.assigned_shift_id,
          },
        );
      }

      const newJoinedAt = input.joined_at ?? existing.joined_at ?? undefined;
      const newStatus = input.status ?? existing.status;
      let terminationDate =
        input.termination_date !== undefined ? input.termination_date : existing.termination_date;

      if (newStatus === "terminated") {
        if (!terminationDate) terminationDate = todayDhaka();
      } else if (input.status && input.status !== "terminated") {
        terminationDate = input.termination_date ?? null;
      }

      if (newStatus === "terminated" && terminationDate && newJoinedAt && terminationDate < newJoinedAt) {
        throw new AppError("Termination date cannot be before the joining date.", 400);
      }
      if (input.joined_at && existing.termination_date && input.joined_at > existing.termination_date) {
        throw new AppError("Joining date cannot be after the termination date.", 400);
      }

      let result: HrmEmployeeRecord | null;
      try {
        result = await HrmEmployeeModel.updateWithClient(client, id, {
          employeeCode: input.employee_code,
          department: input.department,
          designation: input.designation,
          joinedAt: input.joined_at,
          status: input.status,
          terminationDate,
          employmentType: input.employment_type,
          workLocation: input.work_location,
          presentAddress: input.present_address,
          assignedShiftId: input.assigned_shift_id,
          workingDays:
            input.working_days !== undefined
              ? normalizeWorkingDaysInput(input.working_days) ?? null
              : undefined,
          weekendDays: input.weekend_days !== undefined ? mergedWeekendDays : undefined,
          scheduleStartTime: mergedStart,
          scheduleEndTime: mergedEnd,
          scheduleBreakMinutes: mergedBreak,
          scheduleCrossesMidnight: mergedCrosses,
          scheduleCustomEnabled: mergedCustomEnabled,
          updatedBy: actor.userId,
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new AppError("Employee code is already assigned to another employee.", 409);
        }
        throw err;
      }
      if (!result) throw new AppError("Employee not found.", 404);
      await ensureDepartmentExists(client, input.department);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "employee.updated",
          entityType: "employee",
          entityId: id,
          oldValues: existing,
          newValues: result,
        },
        client,
      );
      return result;
    });

    if (input.status === "terminated") {
      await HrmNotificationService.notifyUser({
        userId: updated.user_id,
        type: "hrm_employment_status",
        title: "Employment status updated",
        body: "Your employee profile has been marked as terminated. Contact HR if you believe this is a mistake.",
        link: "/employee",
        email: true,
        emailSubject: "VESTRA employment status update",
      });
    }

    return this.getDetail(id);
  },

  async remove(id: string, actor: Actor) {
    let userId: string | null = null;
    let userEmail = "";
    let employeeName = "";
    await withTransaction(async (client) => {
      const existing = await HrmEmployeeModel.findByIdWithUser(id);
      if (!existing) throw new AppError("Employee not found.", 404);
      userId = String(existing.user_id);
      userEmail = String(existing.email);
      employeeName = String(existing.full_name);

      const dependencies = await client.query<Record<string, number>>(
        `SELECT
           (SELECT COUNT(*)::int FROM employee_schedules WHERE employee_id = $1) AS schedules,
           (SELECT COUNT(*)::int FROM attendance_records WHERE employee_id = $1) AS attendance,
           (SELECT COUNT(*)::int FROM leave_requests WHERE employee_id = $1) AS leave_requests,
           (SELECT COUNT(*)::int FROM shift_exchange_requests WHERE requester_employee_id = $1 OR target_employee_id = $1) AS shift_exchanges,
           (SELECT COUNT(*)::int FROM payroll_items WHERE employee_id = $1) AS payroll_items,
           (SELECT COUNT(*)::int FROM payroll_payouts WHERE employee_id = $1) AS payouts,
           (SELECT COUNT(*)::int FROM leave_ledger WHERE employee_id = $1 AND entry_type IN ('usage','cancellation','adjustment')) AS leave_history`,
        [id],
      );
      const dep = dependencies.rows[0];
      const hasHistory = Object.values(dep ?? {}).some((v) => Number(v) > 0);
      if (hasHistory) {
        throw new AppError(
          "This employee has HRM history and cannot be deleted. Mark the profile as terminated instead.",
          409,
        );
      }

      await client.query("DELETE FROM leave_ledger WHERE employee_id = $1", [id]);
      await client.query("DELETE FROM employee_salary_revisions WHERE employee_id = $1", [id]);
      await client.query("DELETE FROM employees WHERE id = $1", [id]);
      await client.query(
        "UPDATE users SET role = 'customer', updated_at = NOW() WHERE id = $1 AND role = 'employee'",
        [userId],
      );

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "employee.deleted",
          entityType: "employee",
          entityId: id,
          oldValues: { user_id: userId, employee_code: existing.employee_code },
          metadata: { deleted_user_role_demoted_to_customer: true },
        },
        client,
      );
    });

    if (userId) {
      await TokenModel.revokeAllForUser(userId).catch(() => undefined);
      await HrmNotificationService.notifyUser({
        userId,
        type: "hrm_employee_removed",
        title: "Employee profile removed",
        body: "Your employee profile has been removed and your account role has been changed to customer.",
        link: "/user",
        email: true,
        emailSubject: "VESTRA employee profile removed",
      });
    }
    return { id, name: employeeName, email: userEmail };
  },

  async getSalaryHistory(
    employeeId: string,
    filters?: {
      from?: string;
      to?: string;
      changeType?: string;
      department?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<{ revisions: SalaryRevisionRecord[]; total: number }> {
    const employee = await HrmEmployeeModel.findById(employeeId);
    if (!employee) throw new AppError("Employee not found.", 404);
    return HrmEmployeeModel.listSalaryRevisions(employeeId, filters);
  },

  async addSalaryRevision(employeeId: string, input: SalaryRevisionInput, actor: Actor) {
    const lookup = await withTransaction(async (client) => {
      const employee = await HrmEmployeeModel.findById(employeeId, client);
      if (!employee) throw new AppError("Employee not found.", 404);
      if (employee.joined_at && input.effective_from < employee.joined_at) {
        throw new AppError("Effective date cannot be before the employee's joining date.", 400);
      }
      const designation = input.designation.trim();
      const department = input.department.trim();
      if (!designation) throw new AppError("Designation is required.", 400);
      if (!department) throw new AppError("Department is required.", 400);

      const allowances =
        input.house_rent_allowance +
        input.medical_allowance +
        input.transport_allowance +
        input.other_allowances;
      const gross = Math.round((input.basic_salary + allowances + Number.EPSILON) * 100) / 100;
      const currency = input.currency.toUpperCase();

      const { revisions } = await HrmEmployeeModel.listSalaryRevisions(employeeId);
      const previous = revisions[0] ?? null;
      if (previous) {
        const unchanged =
          toCents(previous.basic_salary) === toCents(input.basic_salary) &&
          toCents(previous.house_rent_allowance) === toCents(input.house_rent_allowance) &&
          toCents(previous.medical_allowance) === toCents(input.medical_allowance) &&
          toCents(previous.transport_allowance) === toCents(input.transport_allowance) &&
          toCents(previous.other_allowances) === toCents(input.other_allowances) &&
          String(previous.currency || "BDT").toUpperCase() === currency &&
          String(previous.designation ?? "").trim() === designation &&
          String(previous.department ?? "").trim() === department;
        if (unchanged) {
          return { unchanged: true as const, employee };
        }

        const previousGrossRaw = grossSalaryFromRevision(previous);
        const previousGross = await comparableGross(
          previousGrossRaw,
          previous.currency || "BDT",
          currency,
        );
        const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
        const newGross = round2(gross);
        const prevGross = round2(previousGross);
        if (input.change_type === "increment" && !(newGross > prevGross)) {
          throw new AppError(
            "Increment requires the new gross salary to be greater than the previous gross salary.",
            400,
          );
        }
        if (input.change_type === "decrement" && !(newGross < prevGross)) {
          throw new AppError(
            "Decrement requires the new gross salary to be less than the previous gross salary.",
            400,
          );
        }
        if (input.change_type === "promotion" && newGross < prevGross) {
          throw new AppError(
            "Promotion cannot reduce the gross salary. Use decrement for a salary reduction.",
            400,
          );
        }
      }
      return { unchanged: false as const, employee };
    });

    if (lookup.unchanged) {
      return {
        ...(await this.getDetail(employeeId)),
        unchanged: true,
        message: "No changes detected.",
      };
    }

    const result = await withTransaction(async (client) => {
      const employee = await HrmEmployeeModel.findById(employeeId, client);
      if (!employee) throw new AppError("Employee not found.", 404);
      const allowances =
        input.house_rent_allowance +
        input.medical_allowance +
        input.transport_allowance +
        input.other_allowances;
      const gross = Math.round((input.basic_salary + allowances + Number.EPSILON) * 100) / 100;
      const designation = input.designation.trim();
      const department = input.department.trim();

      const revision = await HrmEmployeeModel.insertSalaryRevision(client, {
        employeeId,
        effectiveFrom: input.effective_from,
        basicSalary: input.basic_salary,
        houseRentAllowance: input.house_rent_allowance,
        medicalAllowance: input.medical_allowance,
        transportAllowance: input.transport_allowance,
        otherAllowances: input.other_allowances,
        currency: input.currency,
        changeType: input.change_type,
        designation,
        department,
        reason: input.reason ?? null,
        createdBy: actor.userId,
      });

      const newDesignation = designation;
      const newDepartment = department;
      await ensureDepartmentExists(client, newDepartment);
      await client.query(
        `UPDATE employees
         SET salary = $2, designation = $3, department = $4, updated_by = $5, updated_at = NOW()
         WHERE id = $1`,
        [employeeId, gross, newDesignation, newDepartment, actor.userId],
      );

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "employee.salary_revision_added",
          entityType: "employee",
          entityId: employeeId,
          oldValues: {
            salary: employee.salary,
            designation: employee.designation,
            department: employee.department,
          },
          newValues: { ...revision, gross_salary: gross },
        },
        client,
      );
      return { revision, employee };
    });

    await HrmNotificationService.notifyUser({
      userId: result.employee.user_id,
      type: "hrm_salary_updated",
      title: "Compensation record updated",
      body: `A ${input.change_type} salary revision is effective from ${input.effective_from}.`,
      link: "/employee/payslips",
    });

    return { ...(await this.getDetail(employeeId)), unchanged: false };
  },

  async getPermissions(employeeId: string) {
    const employee = await HrmEmployeeModel.findById(employeeId);
    if (!employee) throw new AppError("Employee not found.", 404);
    return {
      employee_id: employee.id,
      user_id: employee.user_id,
      permissions: mapPermissionRows(await PermissionModel.listByUser(employee.user_id)),
    };
  },

  async replacePermissions(employeeId: string, input: ReplacePermissionsInput, actor: Actor) {
    const { employee, oldPermissions } = await withTransaction(async (client) => {
      const emp = await HrmEmployeeModel.findById(employeeId, client);
      if (!emp) throw new AppError("Employee not found.", 404);
      const previous = await client.query<EmployeePermissionRow>(
        `SELECT module_key, can_view, can_create, can_update, can_delete
         FROM employee_permissions WHERE user_id = $1 ORDER BY module_key`,
        [emp.user_id],
      );

      const deduped = new Map<
        PermissionModule,
        { module_key: PermissionModule; can_view: boolean; can_create: boolean; can_update: boolean; can_delete: boolean }
      >();
      for (const perm of input.permissions) {
        const existing = deduped.get(perm.module_key);
        if (existing) {
          existing.can_view = existing.can_view || perm.can_view;
          existing.can_create = existing.can_create || perm.can_create;
          existing.can_update = existing.can_update || perm.can_update;
          existing.can_delete = existing.can_delete || perm.can_delete;
        } else {
          deduped.set(perm.module_key, { ...perm });
        }
      }
      const normalized = Array.from(deduped.values());
      await PermissionModel.replaceForUser(client, {
        userId: emp.user_id,
        grantedBy: actor.userId,
        permissions: normalized,
      });

      const newPermissions = await client.query<EmployeePermissionRow>(
        `SELECT module_key, can_view, can_create, can_update, can_delete
         FROM employee_permissions WHERE user_id = $1 ORDER BY module_key`,
        [emp.user_id],
      );

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "employee.permissions_replaced",
          entityType: "employee_permission",
          entityId: emp.user_id,
          oldValues: previous.rows,
          newValues: newPermissions.rows,
        },
        client,
      );
      return { employee: emp, oldPermissions: previous.rows };
    });

    await HrmNotificationService.notifyUser({
      userId: employee.user_id,
      type: "hrm_permissions_updated",
      title: "Your access permissions changed",
      body: "An administrator updated your HRM module permissions. Your updated access is applied immediately in the navigation and profile.",
      link: "/employee",
    });

    return {
      employee_id: employee.id,
      user_id: employee.user_id,
      previous_permissions: oldPermissions,
      permissions: mapPermissionRows(await PermissionModel.listByUser(employee.user_id)),
    };
  },

  async existsForUser(userId: string): Promise<boolean> {
    const { rowCount } = await query("SELECT 1 FROM employees WHERE user_id = $1 LIMIT 1", [userId]);
    return Boolean(rowCount);
  },

  async findEmployeeByUser(userId: string): Promise<HrmEmployeeRecord | null> {
    const { rows } = await query<HrmEmployeeRecord>(
      "SELECT * FROM employees WHERE user_id = $1 LIMIT 1",
      [userId],
    );
    return rows[0] ?? null;
  },
};
