import { Router } from "express";
import { ImageComplianceController } from "../controllers/image-compliance.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth, requireRole("admin"));

router.post("/inspect", ImageComplianceController.inspect);
router.get("/inspections", ImageComplianceController.listInspections);
router.get("/inspections/:id", ImageComplianceController.getInspection);
router.post("/inspections/:id/correct", ImageComplianceController.requestCorrection);
router.post("/inspections/:id/approve", ImageComplianceController.approve);
router.post("/inspections/:id/reject", ImageComplianceController.reject);

export default router;
