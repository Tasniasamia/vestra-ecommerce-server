import { Router } from "express";
import { VirtualTryOnController } from "../controllers/virtual-tryon.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth, requireRole("admin"));

router.post("/generate", VirtualTryOnController.generate);
router.get("/generations", VirtualTryOnController.listGenerations);
router.get("/generations/:id", VirtualTryOnController.getGeneration);
router.post("/generations/:id/inspect", VirtualTryOnController.inspectGenerated);
router.post("/generations/:id/approve", VirtualTryOnController.approve);
router.post("/generations/:id/reject", VirtualTryOnController.reject);
router.post("/generations/:id/retry", VirtualTryOnController.retry);

export default router;