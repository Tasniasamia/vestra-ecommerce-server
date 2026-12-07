import { Router } from "express";
import { CategoryController } from "../controllers/category.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", CategoryController.listPublic);
router.get("/admin", requireAuth, requireRole("admin"), CategoryController.listAdmin);
router.get("/:id", CategoryController.getByIdOrSlug);

router.post("/", requireAuth, requireRole("admin"), CategoryController.create);
router.put("/:id", requireAuth, requireRole("admin"), CategoryController.update);
router.patch("/:id/status", requireAuth, requireRole("admin"), CategoryController.toggleStatus);
router.delete("/:id", requireAuth, requireRole("admin"), CategoryController.delete);

export default router;
