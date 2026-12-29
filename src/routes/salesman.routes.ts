import { Router } from "express";
import { SalesmanController } from "../controllers/salesman.controller";
import {
  requireAuth,
  requirePermission,
  requireRole,
} from "../middlewares/auth.middleware";
import { validateRequest } from "../validators/auth.validator";
import {
  assistedRegisterBodySchema,
  createFollowupBodySchema,
  employeeIdParamSchema,
  followupIdParamSchema,
  listCustomersQuerySchema,
  listFollowupsQuerySchema,
  listSalesmenQuerySchema,
  periodQuerySchema,
  performanceSettingsBodySchema,
  salesmanIdParamSchema,
  updateFollowupBodySchema,
} from "../validators/salesman.validator";

const router = Router();
router.use(requireAuth);

/* ----------------------------- Salesman workspace ----------------------------- */
// Admins pass requirePermission, but service/controller restrict these endpoints
// to active designated salesmen (except follow-up create/update which admins may
// also perform with an explicit salesman target).
router.get(
  "/me",
  requirePermission("salesman", "view"),
  SalesmanController.me,
);
router.get(
  "/dashboard",
  requirePermission("salesman", "view"),
  validateRequest({ query: periodQuerySchema }),
  SalesmanController.dashboard,
);
router.get(
  "/performance",
  requirePermission("salesman", "view"),
  validateRequest({ query: periodQuerySchema }),
  SalesmanController.performance,
);
router.get(
  "/customers",
  requirePermission("salesman", "view"),
  validateRequest({ query: listCustomersQuerySchema }),
  SalesmanController.customers,
);
router.post(
  "/customers/assisted",
  requirePermission("salesman", "create"),
  validateRequest({ body: assistedRegisterBodySchema }),
  SalesmanController.assistedRegister,
);
router.get(
  "/followups",
  requirePermission("salesman", "view"),
  validateRequest({ query: listFollowupsQuerySchema }),
  SalesmanController.followups,
);
router.post(
  "/followups",
  requirePermission("salesman", "create"),
  validateRequest({ body: createFollowupBodySchema }),
  SalesmanController.createFollowup,
);
router.patch(
  "/followups/:id",
  requirePermission("salesman", "update"),
  validateRequest({ params: followupIdParamSchema, body: updateFollowupBodySchema }),
  SalesmanController.updateFollowup,
);

export default router;

/* -------------------------- Admin Salesman Management ------------------------- */
export const adminSalesmanRouter = Router();
adminSalesmanRouter.use(requireAuth, requireRole("admin"));

adminSalesmanRouter.get("/candidates", SalesmanController.adminCandidates);
adminSalesmanRouter.get("/directory", SalesmanController.adminDirectory);
adminSalesmanRouter.get(
  "/leaderboard",
  validateRequest({ query: periodQuerySchema }),
  SalesmanController.adminLeaderboard,
);
adminSalesmanRouter.get(
  "/performance-settings",
  SalesmanController.adminGetSettings,
);
adminSalesmanRouter.put(
  "/performance-settings",
  validateRequest({ body: performanceSettingsBodySchema }),
  SalesmanController.adminUpdateSettings,
);
adminSalesmanRouter.get(
  "/followups",
  validateRequest({ query: listFollowupsQuerySchema }),
  SalesmanController.adminFollowups,
);
adminSalesmanRouter.patch(
  "/followups/:id",
  validateRequest({ params: followupIdParamSchema, body: updateFollowupBodySchema }),
  SalesmanController.adminFollowupUpdate,
);
adminSalesmanRouter.get(
  "/customers",
  validateRequest({ query: listCustomersQuerySchema }),
  SalesmanController.adminCustomers,
);
adminSalesmanRouter.get(
  "/",
  validateRequest({ query: listSalesmenQuerySchema }),
  SalesmanController.adminList,
);
adminSalesmanRouter.get(
  "/:id",
  validateRequest({ params: salesmanIdParamSchema, query: periodQuerySchema }),
  SalesmanController.adminDetail,
);
adminSalesmanRouter.get(
  "/:id/orders",
  validateRequest({ params: salesmanIdParamSchema }),
  SalesmanController.adminOrders,
);
adminSalesmanRouter.post(
  "/:employeeId/assign",
  validateRequest({ params: employeeIdParamSchema }),
  SalesmanController.adminAssign,
);
adminSalesmanRouter.delete(
  "/:employeeId",
  validateRequest({ params: employeeIdParamSchema }),
  SalesmanController.adminRemove,
);
