import { Router } from "express";
import { VirtualTryOnController } from "../controllers/virtual-tryon.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth, requirePermission("products", "view"));

router.post("/generate", requirePermission("products", "create"), VirtualTryOnController.generate);
router.get("/generations", VirtualTryOnController.listGenerations);
router.get("/generations/:id", VirtualTryOnController.getGeneration);
router.post(
  "/generations/:id/inspect",
  requirePermission("products", "update"),
  VirtualTryOnController.inspectGenerated,
);
router.post(
  "/generations/:id/approve",
  requirePermission("products", "update"),
  VirtualTryOnController.approve,
);
router.post(
  "/generations/:id/reject",
  requirePermission("products", "update"),
  VirtualTryOnController.reject,
);
router.post(
  "/generations/:id/retry",
  requirePermission("products", "update"),
  VirtualTryOnController.retry,
);

export default router;