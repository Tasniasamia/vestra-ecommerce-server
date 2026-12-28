import { Router } from "express";
import { PaymentMethodController } from "../controllers/payment-method.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", PaymentMethodController.listPublic);
router.get(
  "/admin",
  requireAuth,
  requirePermission("payment_methods", "view"),
  PaymentMethodController.listAdmin,
);
router.get("/:id", PaymentMethodController.getById);

router.post(
  "/",
  requireAuth,
  requirePermission("payment_methods", "create"),
  PaymentMethodController.create,
);
router.put(
  "/:id",
  requireAuth,
  requirePermission("payment_methods", "update"),
  PaymentMethodController.update,
);
router.patch(
  "/:id",
  requireAuth,
  requirePermission("payment_methods", "update"),
  PaymentMethodController.update,
);
router.delete(
  "/:id",
  requireAuth,
  requirePermission("payment_methods", "delete"),
  PaymentMethodController.delete,
);

export default router;
