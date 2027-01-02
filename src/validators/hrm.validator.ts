import { z } from "zod";

/* ----------------------------- Shared fields ----------------------------- */

export const uuidSchema = z.string().trim().uuid("Invalid identifier format");

export const idParamSchema = z.object({ id: uuidSchema });
export const tokenParamSchema = z.object({
  token: z.string().trim().regex(/^[a-f0-9]{64}$/i, "Invalid or malformed token"),
});

export const dateOnlySchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format")
  .refine((value) => {
    const d = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
  }, "Invalid calendar date");

const isoDateTimeSchema = z
  .string()
  .trim()
  .min(10, "Date/time is required")
  .refine((value) => !Number.isNaN(Date.parse(value)), "Invalid date/time value");

const timeSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Time must use HH:MM or HH:MM:SS (24h)");

const paginationShape = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};

const moneySchema = z.coerce.number().finite().min(0).max(1_000_000_000);

/* ------------------------------ Permissions ------------------------------ */

export const PERMISSION_MODULE_KEYS = [
  "products",
  "categories",
  "looks",
  "orders",
  "payment_methods",
  "pages",
  "site_settings",
  "faqs",
  "contacts",
  "hrm",
  "hrm_dashboard",
  "hrm_employees",
  "hrm_schedules",
  "hrm_attendance",
  "hrm_leave",
  "hrm_shift_exchange",
  "hrm_payroll",
  "hrm_payments",
  "hrm_performance",
  "hrm_activity",
  "salesman",
] as const;

export const permissionModuleSchema = z.enum(PERMISSION_MODULE_KEYS);

export const replacePermissionsBodySchema = z.object({
  permissions: z
    .array(
      z.object({
        module_key: permissionModuleSchema,
        can_view: z.boolean().default(false),
        can_create: z.boolean().default(false),
        can_update: z.boolean().default(false),
        can_delete: z.boolean().default(false),
      }),
    )
    .max(60),
});

/* ------------------------------- Employees ------------------------------- */

const salaryComponentShape = {
  house_rent_allowance: moneySchema.optional(),
  medical_allowance: moneySchema.optional(),
  transport_allowance: moneySchema.optional(),
  other_allowances: moneySchema.optional(),
};

const employmentTypeSchema = z.enum([
  "full_time",
  "part_time",
  "contract",
  "intern",
  "probation",
  "consultant",
]);

const employeeStatusSchema = z.enum(["active", "on_leave", "terminated"]);

const workingDaysSchema = z
  .array(z.coerce.number().int().min(0).max(6))
  .min(1, "Select at least one working day")
  .max(7)
  .refine((days) => new Set(days).size === days.length, "Working days must be unique");

const weekendDaysSchema = z
  .array(z.coerce.number().int().min(0).max(6))
  .max(2, "Select at most 2 weekend days")
  .refine((days) => new Set(days).size === days.length, "Weekend days must be unique");

function validateWeekendOverlap(
  data: { weekend_days?: number[] | null; working_days?: number[] | null },
  ctx: z.RefinementCtx,
) {
  if (!data.weekend_days || !data.working_days) return;
  const overlap = data.weekend_days.filter((day) => data.working_days!.includes(day));
  if (overlap.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["weekend_days"],
      message: "Weekend days cannot overlap with standard working days.",
    });
  }
}

export const createEmployeeBodySchema = z
  .object({
    user_id: uuidSchema.optional(),
    full_name: z.string().trim().min(1).max(160).optional(),
    email: z.string().trim().toLowerCase().email("Valid email is required").optional(),
    phone: z.string().trim().max(40).optional(),
    password: z.string().min(8, "Password must be at least 8 characters").max(128).optional(),
    employee_code: z.string().trim().max(50).optional(),
    department: z.string().trim().max(120).optional(),
    designation: z.string().trim().max(120).optional(),
    salary: moneySchema.optional(),
    basic_salary: moneySchema.optional(),
    ...salaryComponentShape,
    currency: z.string().trim().toUpperCase().length(3).optional(),
    joined_at: dateOnlySchema.optional(),
    status: employeeStatusSchema.optional(),
    employment_type: employmentTypeSchema.optional(),
    work_location: z.string().trim().max(160).optional(),
    present_address: z.string().trim().max(500).optional(),
    assigned_shift_id: uuidSchema.nullable().optional(),
    working_days: workingDaysSchema.nullable().optional(),
    weekend_days: weekendDaysSchema.nullable().optional(),
    schedule_start_time: timeSchema.nullable().optional(),
    schedule_end_time: timeSchema.nullable().optional(),
    schedule_break_minutes: z.coerce.number().int().min(0).max(720).nullable().optional(),
    schedule_crosses_midnight: z.boolean().nullable().optional(),
    schedule_custom_enabled: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    validateWeekendOverlap(data, ctx);
    if (!data.user_id) {
      if (!data.full_name) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["full_name"], message: "Full name is required for a new employee account" });
      }
      if (!data.email) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["email"], message: "Email is required for a new employee account" });
      }
      if (!data.password) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["password"], message: "Initial password is required for a new employee account" });
      } else if (!/(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/.test(data.password)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["password"],
          message: "Password must include uppercase, lowercase and a number",
        });
      }
    }
    if (data.salary === undefined && data.basic_salary === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["salary"],
        message: "Salary or basic_salary is required",
      });
    }
  });

export const updateEmployeeBodySchema = z
  .object({
    employee_code: z.string().trim().min(1).max(50).nullable().optional(),
    department: z.string().trim().max(120).nullable().optional(),
    designation: z.string().trim().max(120).nullable().optional(),
    joined_at: dateOnlySchema.optional(),
    status: employeeStatusSchema.optional(),
    termination_date: dateOnlySchema.nullable().optional(),
    employment_type: employmentTypeSchema.optional(),
    work_location: z.string().trim().max(160).nullable().optional(),
    present_address: z.string().trim().max(500).nullable().optional(),
    assigned_shift_id: uuidSchema.nullable().optional(),
    working_days: workingDaysSchema.nullable().optional(),
    weekend_days: weekendDaysSchema.nullable().optional(),
    schedule_start_time: timeSchema.nullable().optional(),
    schedule_end_time: timeSchema.nullable().optional(),
    schedule_break_minutes: z.coerce.number().int().min(0).max(720).nullable().optional(),
    schedule_crosses_midnight: z.boolean().nullable().optional(),
    schedule_custom_enabled: z.boolean().optional(),
  })
  .superRefine((data, ctx) => validateWeekendOverlap(data, ctx));

export const salaryRevisionBodySchema = z.object({
  effective_from: dateOnlySchema,
  basic_salary: moneySchema,
  house_rent_allowance: moneySchema.default(0),
  medical_allowance: moneySchema.default(0),
  transport_allowance: moneySchema.default(0),
  other_allowances: moneySchema.default(0),
  currency: z.string().trim().toUpperCase().length(3).default("BDT"),
  change_type: z.enum(["increment", "decrement", "promotion", "adjustment", "correction"]),
  designation: z.string().trim().min(1, "Designation is required").max(120),
  department: z.string().trim().min(1, "Department is required").max(120),
  reason: z.string().trim().max(1000).optional(),
});

export const salaryHistoryQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  change_type: z
    .enum(["initial", "increment", "decrement", "promotion", "adjustment", "correction"])
    .optional(),
  department: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const listEmployeesQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  status: employeeStatusSchema.optional(),
  department: z.string().trim().max(120).optional(),
  sort_by: z
    .enum(["created_at", "updated_at", "employee_code", "department", "designation", "joined_at", "salary", "status", "full_name", "email"])
    .optional(),
  sort_dir: z.enum(["asc", "desc"]).optional(),
  ...paginationShape,
});

/* ------------------------------ Departments ------------------------------ */

export const createDepartmentBodySchema = z.object({
  name: z.string().trim().min(1, "Department name is required").max(120),
  description: z.string().trim().max(500).nullable().optional(),
  is_active: z.boolean().optional(),
});

export const updateDepartmentBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  is_active: z.boolean().optional(),
});

const optionalBooleanQuery = z.preprocess(
  (v) => {
    if (v === undefined || v === null || v === "") return undefined;
    if (v === true || v === "true" || v === "1") return true;
    if (v === false || v === "false" || v === "0") return false;
    return v;
  },
  z.boolean().optional(),
);

export const listDepartmentsQuerySchema = z.object({
  include_inactive: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => v === true || v === "true" || v === "1"),
  is_active: optionalBooleanQuery,
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  sort_by: z.enum(["name", "created_at", "updated_at", "employee_count"]).optional().default("name"),
  sort_dir: z.enum(["asc", "desc"]).optional().default("asc"),
});

/* ------------------------- Shifts & schedules ---------------------------- */

const shiftBaseSchema = z.object({
  name: z.string().trim().min(1).max(100),
  start_time: timeSchema,
  end_time: timeSchema,
  crosses_midnight: z.boolean().optional(),
  break_minutes: z.coerce.number().int().min(0).max(720).default(0),
  grace_late_minutes: z.coerce.number().int().min(0).max(240).default(5),
  grace_early_minutes: z.coerce.number().int().min(0).max(240).default(5),
  is_active: z.boolean().optional(),
});

function validateShiftTimes(
  data: { start_time?: string; end_time?: string; crosses_midnight?: boolean },
  ctx: z.RefinementCtx,
) {
  if (data.start_time && data.end_time && data.crosses_midnight === false && data.end_time <= data.start_time) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["end_time"],
      message: "end_time must be after start_time unless crosses_midnight is true",
    });
  }
}

export const createShiftBodySchema = shiftBaseSchema.superRefine(validateShiftTimes);
export const updateShiftBodySchema = shiftBaseSchema.partial().superRefine(validateShiftTimes);

export const createScheduleBodySchema = z.object({
  employee_id: uuidSchema,
  // Optional for employees whose schedule comes from enabled custom times.
  shift_id: uuidSchema.nullable().optional(),
  work_date: dateOnlySchema,
});

export const bulkScheduleBodySchema = z.object({
  employee_ids: z.array(uuidSchema).min(1).max(100),
  shift_id: uuidSchema.nullable().optional(),
  work_dates: z.array(dateOnlySchema).min(1).max(92),
});

export const updateScheduleBodySchema = z.object({
  shift_id: uuidSchema.nullable().optional(),
  work_date: dateOnlySchema.optional(),
});

export const listSchedulesQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  employee_id: uuidSchema.optional(),
  status: z
    .enum(["assigned", "worked", "attempt", "absent", "completed", "cancelled", "swapped"])
    .optional(),
  ...paginationShape,
});

/* ------------------------------ Attendance ------------------------------- */

const attendanceStatusSchema = z.enum([
  "present",
  "late",
  "early_leave",
  "late_and_early",
  "half_day",
  "absent",
]);

export const createAttendanceBodySchema = z.object({
  employee_id: uuidSchema,
  work_date: dateOnlySchema,
  clock_in_at: isoDateTimeSchema,
  clock_out_at: isoDateTimeSchema.nullable().optional(),
  status: attendanceStatusSchema.optional(),
  note: z.string().trim().max(1000).nullable().optional(),
});

export const updateAttendanceBodySchema = z.object({
  clock_in_at: isoDateTimeSchema.optional(),
  clock_out_at: isoDateTimeSchema.nullable().optional(),
  status: attendanceStatusSchema.optional(),
  note: z.string().trim().max(1000).nullable().optional(),
});

export const listAttendanceQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  employee_id: uuidSchema.optional(),
  status: attendanceStatusSchema.optional(),
  ...paginationShape,
});

export const selfAttendanceActionBodySchema = z.object({
  note: z.string().trim().max(500).optional(),
});

export const listSelfAttendanceQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  ...paginationShape,
});

/* -------------------------------- Holidays ------------------------------- */

export const createHolidayBodySchema = z.object({
  holiday_date: dateOnlySchema,
  name: z.string().trim().min(1).max(160),
  is_paid: z.boolean().default(true),
  note: z.string().trim().max(500).nullable().optional(),
});

export const updateHolidayBodySchema = z.object({
  holiday_date: dateOnlySchema.optional(),
  name: z.string().trim().min(1).max(160).optional(),
  is_paid: z.boolean().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export const listHolidaysQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

export const createSpecialWorkingDayBodySchema = z.object({
  work_date: dateOnlySchema,
  name: z.string().trim().min(1).max(160),
  note: z.string().trim().max(500).nullable().optional(),
});

export const updateSpecialWorkingDayBodySchema = z.object({
  work_date: dateOnlySchema.optional(),
  name: z.string().trim().min(1).max(160).optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export const listSpecialWorkingDaysQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

/* --------------------------------- Leave --------------------------------- */

export const createLeaveTypeBodySchema = z.object({
  code: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_-]{2,40}$/, "Code must contain 2-40 lowercase letters, numbers, dashes or underscores"),
  name: z.string().trim().min(1).max(120),
  is_paid: z.boolean().default(true),
  annual_quota_days: z.coerce.number().finite().min(0).max(365).default(0),
  is_active: z.boolean().optional(),
});

export const updateLeaveTypeBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  is_paid: z.boolean().optional(),
  annual_quota_days: z.coerce.number().finite().min(0).max(365).optional(),
  is_active: z.boolean().optional(),
});

const leaveRequestBaseObject = z.object({
  start_date: dateOnlySchema,
  end_date: dateOnlySchema,
  is_partial_day: z.boolean().default(false),
  partial_hours: z.coerce.number().finite().min(0.25).max(24).nullable().optional(),
  reason: z.string().trim().min(3, "Please provide a reason").max(1000),
  attachment_url: z.string().trim().url("Attachment must be a valid URL").nullable().optional(),
});

function validateLeaveRequest(
  data: {
    start_date: string;
    end_date: string;
    is_partial_day?: boolean;
    partial_hours?: number | null;
  },
  ctx: z.RefinementCtx,
) {
  if (data.end_date < data.start_date) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["end_date"],
      message: "end_date must be on or after start_date",
    });
  }
  if (data.is_partial_day) {
    if (data.start_date !== data.end_date) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["end_date"],
        message: "Partial-day leave must be requested for a single date",
      });
    }
    if (data.partial_hours === undefined || data.partial_hours === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["partial_hours"],
        message: "Enter the number of partial hours",
      });
    }
  } else if (data.partial_hours !== undefined && data.partial_hours !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["partial_hours"],
      message: "Partial hours are only allowed for a partial-day leave request",
    });
  }
}

export const createSelfLeaveRequestBodySchema = leaveRequestBaseObject
  .extend({ leave_type_id: uuidSchema })
  .superRefine(validateLeaveRequest);

export const createAdminLeaveRequestBodySchema = leaveRequestBaseObject
  .extend({ employee_id: uuidSchema, leave_type_id: uuidSchema })
  .superRefine(validateLeaveRequest);

export const decisionNoteBodySchema = z.object({
  decision_note: z.string().trim().max(1000).optional(),
});

export const cancelLeaveBodySchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export const listLeaveRequestsQuerySchema = z.object({
  employee_id: uuidSchema.optional(),
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  search: z.string().trim().max(120).optional(),
  department: z.string().trim().max(120).optional(),
  ...paginationShape,
});

export const leaveBalanceQuerySchema = z.object({
  employee_id: uuidSchema.optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

export const adjustLeaveBalanceBodySchema = z.object({
  employee_id: uuidSchema,
  leave_type_id: uuidSchema,
  year: z.coerce.number().int().min(2000).max(2100),
  days: z.coerce.number().finite().refine((v) => v !== 0, "Adjustment days cannot be zero"),
  note: z.string().trim().min(2).max(500),
});

/* ----------------------------- Shift exchange ---------------------------- */

export const createShiftExchangeBodySchema = z.object({
  work_date: dateOnlySchema,
  target_employee_id: uuidSchema,
  requester_note: z.string().trim().max(500).optional(),
});

export const shiftExchangeCalendarQuerySchema = z.object({
  month: z
    .string()
    .trim()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Month must use YYYY-MM format")
    .optional(),
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
});

export const shiftExchangeColleaguesQuerySchema = z.object({
  work_date: dateOnlySchema,
});

export const shiftExchangeTokenRespondBodySchema = z.object({
  action: z.enum(["accept", "reject", "approve"]),
  note: z.string().trim().max(1000).optional(),
});

export const shiftExchangeDecisionBodySchema = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().trim().max(1000).optional(),
});
export const managerShiftExchangeDecisionBodySchema = shiftExchangeDecisionBodySchema;

export const cancelShiftExchangeBodySchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export const listShiftExchangesQuerySchema = z.object({
  employee_id: uuidSchema.optional(),
  status: z
    .enum(["pending_target", "pending_approval", "approved", "rejected", "cancelled", "expired"])
    .optional(),
  ...paginationShape,
});

/* -------------------------------- Payroll -------------------------------- */

export const createPayrollPolicyBodySchema = z.object({
  effective_from: dateOnlySchema,
  currency: z.string().trim().toUpperCase().length(3).default("BDT"),
  late_grace_minutes: z.coerce.number().int().min(0).max(240).default(5),
  early_leave_grace_minutes: z.coerce.number().int().min(0).max(240).default(5),
  late_penalty_amount: moneySchema.default(0),
  early_leave_penalty_amount: moneySchema.default(0),
  late_free_occurrences: z.coerce.number().int().min(0).max(100).default(0),
  absence_penalty_multiplier: z.coerce.number().finite().min(0).max(10).default(1),
  unpaid_leave_penalty_multiplier: z.coerce.number().finite().min(0).max(10).default(1),
  overtime_multiplier: z.coerce.number().finite().min(0).max(10).default(1.5),
  weekly_off_days: z.array(z.coerce.number().int().min(0).max(6)).max(7).default([5, 6]),
  standard_workday_minutes: z.coerce.number().int().min(60).max(1440).default(480),
  net_pay_floor_zero: z.boolean().default(true),
  late_deduction_method: z.enum(["per_minute", "flat_per_occurrence"]).default("per_minute"),
  notes: z.string().trim().max(1000).nullable().optional(),
});

export const createPayrollRunBodySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  pay_date: dateOnlySchema.optional(),
  policy_version_id: uuidSchema.optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});

export const listPayrollRunsQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  status: z.enum(["draft", "calculated", "approved", "paid", "cancelled"]).optional(),
  ...paginationShape,
});

export const createPayrollAdjustmentBodySchema = z.object({
  employee_id: uuidSchema,
  kind: z.enum(["addition", "deduction"]),
  label: z.string().trim().min(1).max(160),
  amount: z.coerce.number().finite().positive("Amount must be greater than zero").max(1_000_000_000),
  reason: z.string().trim().max(1000).optional(),
  idempotency_key: z.string().trim().min(3).max(120).optional(),
});

export const payoutIdParamSchema = idParamSchema;

export const createPayoutBodySchema = z.object({
  payroll_item_id: uuidSchema,
  provider: z.enum(["stripe", "cash"]),
  destination_masked: z.string().trim().max(100).optional(),
  note: z.string().trim().max(500).optional(),
  idempotency_key: z.string().trim().min(3).max(120).optional(),
});

export const cancelPayoutBodySchema = z.object({
  note: z.string().trim().max(500).optional(),
});

export const listPayoutsQuerySchema = z.object({
  payroll_run_id: uuidSchema.optional(),
  employee_id: uuidSchema.optional(),
  status: z.enum(["pending", "paid", "failed", "cancelled"]).optional(),
  provider: z.enum(["stripe", "cash"]).optional(),
  payment_status: z
    .enum(["pending", "paid", "failed", "cancelled", "employee_confirmed"])
    .optional(),
  ...paginationShape,
});

/* --------------------------- Performance / Audit -------------------------- */

export const performanceQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  department: z.string().trim().max(120).optional(),
});

export const performanceSettingsBodySchema = z
  .object({
    attendance_weight: z.coerce.number().finite().min(0).max(1),
    punctuality_weight: z.coerce.number().finite().min(0).max(1),
    overtime_weight: z.coerce.number().finite().min(0).max(1),
    overtime_points_per_hour: z.coerce.number().finite().min(0).max(1000),
  })
  .superRefine((data, ctx) => {
    const sum = data.attendance_weight + data.punctuality_weight + data.overtime_weight;
    if (Math.abs(sum - 1) > 0.001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["attendance_weight"],
        message: "Weights must add up to 1.0 (100%).",
      });
    }
  });

export const auditQuerySchema = z.object({
  actor_user_id: uuidSchema.optional(),
  entity_type: z.string().trim().max(60).optional(),
  entity_id: z.string().trim().max(120).optional(),
  action: z.string().trim().max(100).optional(),
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  ...paginationShape,
});

export const notificationIdParamSchema = idParamSchema;

export const listNotificationsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const listSelfSchedulesQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(31),
});

export const selfPerformanceQuerySchema = z.object({
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
});

export const adjustmentParamsSchema = z.object({
  id: uuidSchema,
  adjustmentId: uuidSchema,
});

/* ---------------------------- Inferred types ----------------------------- */

export type CreateDepartmentInput = z.infer<typeof createDepartmentBodySchema>;
export type UpdateDepartmentInput = z.infer<typeof updateDepartmentBodySchema>;
export type CreateEmployeeInput = z.infer<typeof createEmployeeBodySchema>;
export type UpdateEmployeeInput = z.infer<typeof updateEmployeeBodySchema>;
export type SalaryRevisionInput = z.infer<typeof salaryRevisionBodySchema>;
export type ReplacePermissionsInput = z.infer<typeof replacePermissionsBodySchema>;
export type CreateShiftInput = z.infer<typeof createShiftBodySchema>;
export type CreateScheduleInput = z.infer<typeof createScheduleBodySchema>;
export type BulkScheduleInput = z.infer<typeof bulkScheduleBodySchema>;
export type CreateAttendanceInput = z.infer<typeof createAttendanceBodySchema>;
export type UpdateAttendanceInput = z.infer<typeof updateAttendanceBodySchema>;
export type CreateHolidayInput = z.infer<typeof createHolidayBodySchema>;
export type UpdateHolidayInput = z.infer<typeof updateHolidayBodySchema>;
export type CreateSpecialWorkingDayInput = z.infer<typeof createSpecialWorkingDayBodySchema>;
export type UpdateSpecialWorkingDayInput = z.infer<typeof updateSpecialWorkingDayBodySchema>;
export type PerformanceSettingsInput = z.infer<typeof performanceSettingsBodySchema>;
export type CreateLeaveTypeInput = z.infer<typeof createLeaveTypeBodySchema>;
export type UpdateLeaveTypeInput = z.infer<typeof updateLeaveTypeBodySchema>;
export type CreateSelfLeaveRequestInput = z.infer<typeof createSelfLeaveRequestBodySchema>;
export type CreateAdminLeaveRequestInput = z.infer<typeof createAdminLeaveRequestBodySchema>;
export type CreateShiftExchangeInput = z.infer<typeof createShiftExchangeBodySchema>;
export type ShiftExchangeCalendarQuery = z.infer<typeof shiftExchangeCalendarQuerySchema>;
export type CreatePayrollPolicyInput = z.infer<typeof createPayrollPolicyBodySchema>;
export type CreatePayrollRunInput = z.infer<typeof createPayrollRunBodySchema>;
export type CreatePayrollAdjustmentInput = z.infer<typeof createPayrollAdjustmentBodySchema>;
export type CreatePayoutInput = z.infer<typeof createPayoutBodySchema>;
