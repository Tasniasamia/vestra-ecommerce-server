import { Router } from "express";
import { CouponController } from "../controllers/coupon.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.post("/validate", requireAuth, CouponController.validate);

router.get("/", requireAuth, requirePermission("orders", "view"), CouponController.listAdmin);
router.post("/", requireAuth, requirePermission("orders", "create"), CouponController.create);
router.patch("/:id", requireAuth, requirePermission("orders", "update"), CouponController.update);
router.delete("/:id", requireAuth, requirePermission("orders", "delete"), CouponController.remove);

export default router;
