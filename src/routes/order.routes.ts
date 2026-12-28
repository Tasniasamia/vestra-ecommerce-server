import { Router } from "express";
import { OrderController } from "../controllers/order.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth);
router.post("/checkout", OrderController.checkout);
router.post("/confirm-payment", OrderController.confirmPayment);
router.get("/mine", OrderController.myOrders);

// Admin routes must be registered before the generic /:idOrNumber route.
router.get("/admin", requirePermission("orders", "view"), OrderController.adminList);
router.patch(
  "/admin/:id/status",
  requirePermission("orders", "update"),
  OrderController.adminUpdateStatus,
);

router.get("/:idOrNumber", OrderController.getOne);

export default router;
