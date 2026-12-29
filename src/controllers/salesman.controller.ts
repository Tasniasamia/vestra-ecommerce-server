import type { Request, Response } from "express";
import type { z } from "zod";
import { UserModel } from "../models/user.model";
import { OrderModel, type AdminOrderRecord } from "../models/order.model";
import { SalesmanModel, type FollowupStatus } from "../models/salesman.model";
import { SalesmanService, type SalesmanActor } from "../services/salesman/salesman.service";
import { issueAndSendOtp } from "./auth.controller";
import { hashPassword } from "../utils/crypto";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import type { ListOrderQuery } from "../validators/order.validator";
import { listOrderQuerySchema } from "../validators/order.validator";
import type {
  createFollowupBodySchema,
  updateFollowupBodySchema,
  assistedRegisterBodySchema,
  performanceSettingsBodySchema,
} from "../validators/salesman.validator";

function getActor(req: Request): SalesmanActor {
  if (!req.user) throw new AppError("Authentication required.", 401);
  return {
    userId: req.user.sub,
    employeeId: req.hrmEmployee?.id ?? null,
    isAdmin: req.user.role === "admin",
  };
}

type Query = Record<string, unknown>;

export const SalesmanController = {
  /* --------------------------- Salesman workspace --------------------------- */
  me: asyncHandler(async (req: Request, res: Response) => {
    const data = await SalesmanService.getMyProfile(getActor(req));
    return res.status(200).json({ success: true, data });
  }),

  dashboard: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const data = await SalesmanService.getMyDashboard(getActor(req), {
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    return res.status(200).json({ success: true, data });
  }),

  performance: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const data = await SalesmanService.getMyPerformance(getActor(req), {
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    return res.status(200).json({ success: true, data });
  }),

  customers: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const customers = await SalesmanService.listMyCustomers(getActor(req), {
      search: typeof q.search === "string" ? q.search : undefined,
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    return res.status(200).json({ success: true, data: { customers } });
  }),

  assistedRegister: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof assistedRegisterBodySchema>;
    const passwordHash = await hashPassword(body.password);
    const result = await SalesmanService.assistedRegister(
      getActor(req),
      {
        full_name: body.full_name,
        email: body.email,
        password_hash: passwordHash,
        phone: body.phone,
      },
      async (userId) => {
        const user = await UserModel.findById(userId);
        if (!user) throw new AppError("Customer not found after creation.", 500);
        await issueAndSendOtp(user, "register");
      },
    );
    return res.status(201).json({
      success: true,
      message:
        "Customer registered. They must verify their email with the OTP before the onboarding counts.",
      data: result,
    });
  }),

  followups: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const followups = await SalesmanService.listMyFollowups(getActor(req), {
      status: q.status === "pending" || q.status === "completed" ? q.status : undefined,
      customer_id: typeof q.customer_id === "string" ? q.customer_id : undefined,
      search: typeof q.search === "string" ? q.search : undefined,
      overdue: q.overdue === true || q.overdue === "true" || q.overdue === "1",
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    return res.status(200).json({ success: true, data: { followups } });
  }),

  createFollowup: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof createFollowupBodySchema>;
    const followup = await SalesmanService.createFollowup(getActor(req), {
      salesman_employee_id: body.salesman_employee_id,
      customer_user_id: body.customer_user_id,
      order_id: body.order_id ?? null,
      note: body.note,
      follow_up_at: new Date(body.follow_up_at).toISOString(),
      next_follow_up_at: body.next_follow_up_at
        ? new Date(body.next_follow_up_at).toISOString()
        : null,
    });
    return res.status(201).json({
      success: true,
      message: "Follow-up scheduled (pending until completed).",
      data: { followup },
    });
  }),

  updateFollowup: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    const body = req.body as z.infer<typeof updateFollowupBodySchema>;
    const followup = await SalesmanService.updateFollowup(getActor(req), id, {
      note: body.note,
      follow_up_at: body.follow_up_at ? new Date(body.follow_up_at).toISOString() : undefined,
      next_follow_up_at:
        body.next_follow_up_at === undefined
          ? undefined
          : body.next_follow_up_at === null
            ? null
            : new Date(body.next_follow_up_at).toISOString(),
      status: body.status,
      outcome: body.outcome,
    });
    return res.status(200).json({
      success: true,
      message: "Follow-up updated.",
      data: { followup },
    });
  }),

  /* ---------------------- Admin salesman management ---------------------- */
  adminCandidates: asyncHandler(async (_req: Request, res: Response) => {
    const employees = await SalesmanService.getAdminCandidates();
    return res.status(200).json({ success: true, data: { employees } });
  }),

  adminDirectory: asyncHandler(async (_req: Request, res: Response) => {
    const salesmen = await SalesmanService.listSalesmenDirectory();
    return res.status(200).json({ success: true, data: { salesmen } });
  }),

  adminList: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const data = await SalesmanService.getLeaderboard({
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    const search = typeof q.search === "string" ? q.search.trim().toLowerCase() : "";
    const leaderboard = search
      ? data.leaderboard.filter((row) =>
          [row.salesman.full_name, row.salesman.email, row.salesman.employee_code ?? ""]
            .join(" ")
            .toLowerCase()
            .includes(search),
        )
      : data.leaderboard;
    return res.status(200).json({
      success: true,
      data: { ...data, leaderboard },
    });
  }),

  adminDetail: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const data = await SalesmanService.getSalesmanDetail(String(req.params.id), {
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    return res.status(200).json({ success: true, data });
  }),

  adminAssign: asyncHandler(async (req: Request, res: Response) => {
    const data = await SalesmanService.assignSalesman(String(req.params.employeeId), req.user!.sub);
    return res.status(200).json({
      success: true,
      message: "Employee designated as salesman.",
      data,
    });
  }),

  adminRemove: asyncHandler(async (req: Request, res: Response) => {
    const data = await SalesmanService.removeSalesman(String(req.params.employeeId), req.user!.sub);
    return res.status(200).json({
      success: true,
      message: "Salesman responsibility removed. Historical records are preserved.",
      data: { profile: data },
    });
  }),

  adminFollowups: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const followups = await SalesmanService.listAllFollowups({
      salesman_employee_id:
        typeof q.salesman_id === "string" ? q.salesman_id : undefined,
      status: q.status === "pending" || q.status === "completed" ? (q.status as FollowupStatus) : undefined,
      customer_id: typeof q.customer_id === "string" ? q.customer_id : undefined,
      search: typeof q.search === "string" ? q.search : undefined,
      overdue: q.overdue === true || q.overdue === "true" || q.overdue === "1",
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    return res.status(200).json({ success: true, data: { followups } });
  }),

  adminCustomers: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const customers = await SalesmanService.listAllCustomers({
      salesman_employee_id:
        typeof q.salesman_id === "string" ? q.salesman_id : undefined,
      search: typeof q.search === "string" ? q.search : undefined,
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    return res.status(200).json({ success: true, data: { customers } });
  }),

  adminOrders: asyncHandler(async (req: Request, res: Response) => {
    const query = listOrderQuerySchema.parse(req.query) as ListOrderQuery;
    const q = req.query as Query;
    const salesmanId = String(req.params.id);
    const confirmedOnly = q.view === "confirmations";
    const result = await OrderModel.listAll({
      search: query.search || undefined,
      status: query.status,
      paymentStatus: query.payment_status,
      paymentMethod: query.payment_method,
      assignedSalesman: confirmedOnly ? undefined : salesmanId,
      confirmedBySalesman: confirmedOnly ? salesmanId : undefined,
      fromDate: query.from_date,
      toDate: query.to_date,
      page: query.page,
      limit: query.limit,
      sortBy: confirmedOnly ? "confirmed_at" : query.sort_by,
      sortDir: query.sort_dir,
      includeItems: query.include_items ?? true,
    });
    return res.status(200).json({
      success: true,
      data: {
        orders: result.items as AdminOrderRecord[],
        pagination: {
          page: query.page,
          limit: query.limit,
          total: result.total,
          totalPages: Math.ceil(result.total / query.limit),
        },
      },
    });
  }),

  adminFollowupUpdate: asyncHandler(async (req: Request, res: Response) => {
    // Reuse the shared update logic; admin may update any follow-up (e.g. outcome notes).
    const id = Number(req.params.id);
    const body = req.body as z.infer<typeof updateFollowupBodySchema>;
    const followup = await SalesmanService.updateFollowup(getActor(req), id, {
      note: body.note,
      follow_up_at: body.follow_up_at ? new Date(body.follow_up_at).toISOString() : undefined,
      next_follow_up_at:
        body.next_follow_up_at === undefined
          ? undefined
          : body.next_follow_up_at === null
            ? null
            : new Date(body.next_follow_up_at).toISOString(),
      status: body.status,
      outcome: body.outcome,
    });
    return res.status(200).json({ success: true, message: "Follow-up updated.", data: { followup } });
  }),

  adminLeaderboard: asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Query;
    const data = await SalesmanService.getLeaderboard({
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
    });
    return res.status(200).json({ success: true, data });
  }),

  adminGetSettings: asyncHandler(async (_req: Request, res: Response) => {
    const settings = await SalesmanService.getPerformanceSettings();
    return res.status(200).json({ success: true, data: { settings } });
  }),

  adminUpdateSettings: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof performanceSettingsBodySchema>;
    const settings = await SalesmanService.updatePerformanceSettings(
      {
        onboarding_weight: body.onboarding_weight,
        confirmation_weight: body.confirmation_weight,
        followup_weight: body.followup_weight,
        attendance_weight: body.attendance_weight,
        onboarding_target: body.onboarding_target,
      },
      req.user!.sub,
    );
    return res.status(200).json({
      success: true,
      message: "Salesman performance settings updated.",
      data: { settings },
    });
  }),
};
