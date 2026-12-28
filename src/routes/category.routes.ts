import { Router } from "express";
import { CategoryController } from "../controllers/category.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", CategoryController.listPublic);
router.get("/admin", requireAuth, requirePermission("categories", "view"), CategoryController.listAdmin);
router.get("/:id", CategoryController.getByIdOrSlug);

router.post("/", requireAuth, requirePermission("categories", "create"), CategoryController.create);
router.put("/:id", requireAuth, requirePermission("categories", "update"), CategoryController.update);
router.patch(
  "/:id/status",
  requireAuth,
  requirePermission("categories", "update"),
  CategoryController.toggleStatus,
);
router.delete(
  "/:id",
  requireAuth,
  requirePermission("categories", "delete"),
  CategoryController.delete,
);

export default router;
