import { Router } from "express";
import { LookController } from "../controllers/look.controller";
import { optionalAuth, requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", LookController.listPublic);
router.get("/admin", requireAuth, requireRole("admin"), LookController.listAdmin);
router.get("/:id", optionalAuth, LookController.getById);

router.post("/", requireAuth, requireRole("admin"), LookController.create);
router.put("/:id", requireAuth, requireRole("admin"), LookController.update);
router.patch("/:id/status", requireAuth, requireRole("admin"), LookController.toggleStatus);
router.delete("/:id", requireAuth, requireRole("admin"), LookController.delete);

export default router;
