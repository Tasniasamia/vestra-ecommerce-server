import type { NextFunction, Request, Response } from "express";
import { query } from "../config/db";
import { AppError } from "../utils/AppError";
import { verifyAccessToken } from "../utils/crypto";
import { PermissionModel } from "../models/permission.model";
import type {
  HrmEmployeeRecord,
  PermissionAction,
  PermissionModule,
  UserRecord,
  UserRole,
} from "../types";

/** Require a valid Bearer JWT access token backed by an active database user. */
export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return next(new AppError("Authentication required.", 401));
  }

  const token = header.slice(7).trim();
  let payload: ReturnType<typeof verifyAccessToken>;
  try {
    payload = verifyAccessToken(token);
  } catch {
    return next(new AppError("Invalid or expired access token.", 401));
  }

  void (async () => {
    const { rows } = await query<UserRecord>(
      "SELECT * FROM users WHERE id = $1 LIMIT 1",
      [payload.sub],
    );
    const user = rows[0];
    if (!user) {
      throw new AppError("Account is unavailable.", 401);
    }
    if (!user.is_active) {
      throw new AppError("Your account has been deactivated. Contact support.", 403);
    }

    // Always trust the current database role rather than a potentially stale JWT role.
    req.user = { sub: user.id, email: user.email, role: user.role, sid: payload.sid };

    if (user.role === "employee") {
      const empResult = await query<HrmEmployeeRecord>(
        "SELECT * FROM employees WHERE user_id = $1 LIMIT 1",
        [user.id],
      );
      req.hrmEmployee = empResult.rows[0];
    }
    return next();
  })().catch(next);
}

/** Attach req.user if a valid Bearer token is present, otherwise continue as guest. */
export function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    const token = header.slice(7).trim();
    try {
      const payload = verifyAccessToken(token);
      req.user = { sub: payload.sub, email: payload.email, role: payload.role, sid: payload.sid };
    } catch {
      /* ignore invalid/expired token on public read */
    }
  }
  return next();
}

/** Require one of the allowed roles. */
export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new AppError("Authentication required.", 401));
    if (!roles.includes(req.user.role)) {
      return next(new AppError("You do not have permission to perform this action.", 403));
    }
    return next();
  };
}

function assertActiveEmployee(req: Request): HrmEmployeeRecord {
  if (!req.user) throw new AppError("Authentication required.", 401);
  if (req.user.role !== "employee") {
    throw new AppError("Forbidden: employee self-service access required.", 403);
  }
  if (!req.hrmEmployee) {
    throw new AppError("No employee profile is linked to this account. Contact HR.", 403);
  }
  if (req.hrmEmployee.status === "terminated") {
    throw new AppError("This employee profile is terminated.", 403);
  }
  return req.hrmEmployee;
}

/** Employee self-service guard: employee role + active/on-leave employee profile. */
export function requireEmployeeSelf(req: Request, _res: Response, next: NextFunction) {
  try {
    assertActiveEmployee(req);
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * HRM Module Permission Guard:
 * - admin always passes
 * - employee must have an active employee profile and the granted CRUD flag in employee_permissions
 * - customer is denied
 */
export function requirePermission(moduleKey: PermissionModule, action: PermissionAction) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!req.user) return next(new AppError("Authentication required.", 401));
      if (req.user.role === "admin") return next();
      if (req.user.role !== "employee") {
        return next(new AppError("Forbidden: staff access required.", 403));
      }
      if (!req.hrmEmployee) {
        return next(new AppError("No employee profile is linked to this account.", 403));
      }
      if (req.hrmEmployee.status === "terminated") {
        return next(new AppError("This employee profile is terminated.", 403));
      }

      const allowed = await PermissionModel.hasPermission(req.user.sub, moduleKey, action);
      if (!allowed) {
        return next(
          new AppError(`Forbidden: missing '${action}' permission for '${moduleKey}'.`, 403),
        );
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
