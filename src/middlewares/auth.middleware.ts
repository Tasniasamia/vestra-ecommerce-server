import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/AppError";
import { verifyAccessToken } from "../utils/crypto";
import { PermissionModel } from "../models/permission.model";
import type { PermissionAction, PermissionModule, UserRole } from "../types";

/** Require a valid Bearer JWT access token. */
export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return next(new AppError("Authentication required.", 401));
  }

  const token = header.slice(7).trim();
  try {
    req.user = verifyAccessToken(token);
    return next();
  } catch {
    return next(new AppError("Invalid or expired access token.", 401));
  }
}

/** Attach req.user if a valid Bearer token is present, otherwise continue as guest. */
export function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    const token = header.slice(7).trim();
    try {
      req.user = verifyAccessToken(token);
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

/**
 * HRM Module Permission Guard:
 * - admin always passes
 * - employee must hold the granted CRUD flag in employee_permissions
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
