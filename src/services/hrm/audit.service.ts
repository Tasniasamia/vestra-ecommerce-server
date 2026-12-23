import type { Request } from "express";
import type { PoolClient } from "pg";
import { HrmActivityModel, type AuditLogInput } from "../../models/hrm/activity.model";

export const HrmAuditService = {
  fromRequest(
    req: Request,
    input: Omit<AuditLogInput, "actorUserId" | "actorEmployeeId" | "actorEmail" | "ipAddress" | "userAgent">,
  ): AuditLogInput {
    return {
      actorUserId: req.user?.sub ?? null,
      actorEmployeeId: req.hrmEmployee?.id ?? null,
      actorEmail: req.user?.email ?? null,
      ipAddress: req.ip ?? null,
      userAgent: req.headers["user-agent"] ? String(req.headers["user-agent"]) : null,
      ...input,
    };
  },

  async record(
    entry: AuditLogInput,
    client?: PoolClient,
  ): Promise<void> {
    try {
      await HrmActivityModel.insertAudit(entry, client);
    } catch (err) {
      // Audit failures should be visible but must not silently corrupt responses.
      console.error("Failed to write HRM audit log:", err instanceof Error ? err.message : err);
    }
  },

  async recordOrThrow(entry: AuditLogInput, client?: PoolClient): Promise<void> {
    await HrmActivityModel.insertAudit(entry, client);
  },
};
