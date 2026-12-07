import { Router } from "express";
import { ImageStandardController } from "../controllers/image-standard.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth, requireRole("admin"));

router.get("/", ImageStandardController.list);
router.get("/resolve", ImageStandardController.resolve);
router.get("/:id", ImageStandardController.getById);
router.post("/", ImageStandardController.create);
router.put("/:id", ImageStandardController.update);
router.patch("/:id/status", ImageStandardController.toggleStatus);
router.delete("/:id", ImageStandardController.remove);

export default router;
