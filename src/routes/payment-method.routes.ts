import { Router } from "express";
import { PaymentMethodController } from "../controllers/payment-method.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", PaymentMethodController.listPublic);
router.get("/admin", requireAuth, requireRole("admin"), PaymentMethodController.listAdmin);
router.get("/:id", PaymentMethodController.getById);

router.post("/", requireAuth, requireRole("admin"), PaymentMethodController.create);
router.put("/:id", requireAuth, requireRole("admin"), PaymentMethodController.update);
router.patch("/:id", requireAuth, requireRole("admin"), PaymentMethodController.update);
router.delete("/:id", requireAuth, requireRole("admin"), PaymentMethodController.delete);

export default router;
