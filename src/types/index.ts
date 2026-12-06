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
  | "hrm";

export type PermissionAction = "view" | "create" | "update" | "delete";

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
}

export interface JwtPayload {
  sub: string;
  email: string;
  role: UserRole;
}

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}
