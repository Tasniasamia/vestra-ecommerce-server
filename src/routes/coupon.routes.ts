import { Router } from "express";
import { CouponController } from "../controllers/coupon.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.post("/validate", requireAuth, CouponController.validate);

router.use(requireAuth, requireRole("admin"));
router.get("/", CouponController.listAdmin);
router.post("/", CouponController.create);
router.patch("/:id", CouponController.update);
router.delete("/:id", CouponController.remove);

export default router;
