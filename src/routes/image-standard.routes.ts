import { Router } from "express";
import { ImageStandardController } from "../controllers/image-standard.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth, requirePermission("products", "view"));

router.get("/", ImageStandardController.list);
router.get("/resolve", ImageStandardController.resolve);
router.get("/:id", ImageStandardController.getById);
router.post("/", requirePermission("products", "create"), ImageStandardController.create);
router.put("/:id", requirePermission("products", "update"), ImageStandardController.update);
router.patch(
  "/:id/status",
  requirePermission("products", "update"),
  ImageStandardController.toggleStatus,
);
router.delete(
  "/:id",
  requirePermission("products", "delete"),
  ImageStandardController.remove,
);

export default router;
