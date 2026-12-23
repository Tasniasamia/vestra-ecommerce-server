import type { Request } from "express";
import { AppError } from "../utils/AppError";
import type { HrmEmployeeRecord } from "../types";

export interface HrmActor {
  userId: string;
  email: string;
  employeeId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export function getActor(req: Request): HrmActor {
  if (!req.user) throw new AppError("Authentication required.", 401);
  return {
    userId: req.user.sub,
    email: req.user.email,
    employeeId: req.hrmEmployee?.id ?? null,
    ipAddress: req.ip ?? null,
    userAgent: req.headers["user-agent"] ? String(req.headers["user-agent"]) : null,
  };
}

export function getEmployee(req: Request): HrmEmployeeRecord {
  if (!req.hrmEmployee) {
    throw new AppError("No employee profile is linked to this account.", 403);
  }
  return req.hrmEmployee;
}

export function paginationMeta(page: number, limit: number, total: number) {
  return {
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
  };
}
