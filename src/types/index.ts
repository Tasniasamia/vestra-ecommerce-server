export type UserRole = "customer" | "employee" | "admin";

export type OtpPurpose = "register" | "password_reset";

export type PermissionModule =
  | "products"
  | "categories"
  | "looks"
  | "orders"
  | "payment_methods"
  | "pages"
  | "site_settings"
  | "faqs"
  | "contacts"
  | "hrm"
  | "hrm_dashboard"
  | "hrm_employees"
  | "hrm_schedules"
  | "hrm_attendance"
  | "hrm_leave"
  | "hrm_shift_exchange"
  | "hrm_payroll"
  | "hrm_payments"
  | "hrm_performance"
  | "hrm_activity"
  | "salesman";

export type PermissionAction = "view" | "create" | "update" | "delete";

export interface HrmEmployeeRecord {
  id: string;
  user_id: string;
  employee_code: string | null;
  department: string | null;
  designation: string | null;
  salary: string | number | null;
  joined_at: string | null;
  status: "active" | "on_leave" | "terminated";
  manager_id: string | null;
  employment_type: string;
  assigned_shift_id: string | null;
  working_days: number[] | null;
  weekend_days?: number[] | null;
  schedule_start_time: string | null;
  schedule_end_time: string | null;
  schedule_break_minutes: number | null;
  schedule_crosses_midnight: boolean | null;
  schedule_custom_enabled?: boolean;
  work_location: string | null;
  present_address: string | null;
  termination_date: string | null;
  is_salesman?: boolean;
  salesman_referral_code?: string | null;
  salesman_assigned_at?: string | null;
  salesman_assigned_by?: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserRecord {
  id: string;
  full_name: string;
  email: string;
  password_hash: string;
  phone: string | null;
  avatar_url: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  country: string | null;
  role: UserRole;
  is_verified: boolean;
  two_factor_enabled: boolean;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SafeUser {
  id: string;
  full_name: string;
  email: string;
  phone: string | null;
  avatar_url: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  country: string | null;
  role: UserRole;
  is_verified: boolean;
  two_factor_enabled: boolean;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface JwtPayload {
  sub: string;
  email: string;
  role: UserRole;
  sid?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
      hrmEmployee?: HrmEmployeeRecord;
    }
  }
}
