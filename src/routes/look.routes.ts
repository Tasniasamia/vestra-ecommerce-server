import { Router } from "express";
import { LookController } from "../controllers/look.controller";
import { optionalAuth, requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", LookController.listPublic);
router.get("/admin", requireAuth, requirePermission("looks", "view"), LookController.listAdmin);
router.get("/:id", optionalAuth, LookController.getById);

router.post("/", requireAuth, requirePermission("looks", "create"), LookController.create);
router.put("/:id", requireAuth, requirePermission("looks", "update"), LookController.update);
router.patch(
  "/:id/status",
  requireAuth,
  requirePermission("looks", "update"),
  LookController.toggleStatus,
);
router.delete("/:id", requireAuth, requirePermission("looks", "delete"), LookController.delete);

export default router;
