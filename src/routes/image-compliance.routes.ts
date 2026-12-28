import { Router } from "express";
import { ImageComplianceController } from "../controllers/image-compliance.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth, requirePermission("products", "view"));

router.post("/inspect", requirePermission("products", "create"), ImageComplianceController.inspect);
router.get("/inspections", ImageComplianceController.listInspections);
router.get("/inspections/:id", ImageComplianceController.getInspection);
router.post(
  "/inspections/:id/correct",
  requirePermission("products", "update"),
  ImageComplianceController.requestCorrection,
);
router.post(
  "/inspections/:id/approve",
  requirePermission("products", "update"),
  ImageComplianceController.approve,
);
router.post(
  "/inspections/:id/reject",
  requirePermission("products", "update"),
  ImageComplianceController.reject,
);

export default router;
