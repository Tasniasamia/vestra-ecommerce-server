import { Router } from "express";
import { OrderController } from "../controllers/order.controller";
import { requireAuth, requirePermission, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth);
router.post("/checkout", OrderController.checkout);
router.post("/confirm-payment", OrderController.confirmPayment);
router.get("/mine", OrderController.myOrders);

// Admin / staff routes must be registered before the generic /:idOrNumber route.
router.get("/admin", requirePermission("orders", "view"), OrderController.adminList);
router.post(
  "/admin/:id/confirm",
  requirePermission("orders", "update"),
  OrderController.adminConfirm,
);
router.patch(
  "/admin/:id/assign",
  requireRole("admin"),
  OrderController.adminAssign,
);
router.patch(
  "/admin/:id/status",
  requirePermission("orders", "update"),
  OrderController.adminUpdateStatus,
);

router.get("/:idOrNumber", OrderController.getOne);

export default router;
