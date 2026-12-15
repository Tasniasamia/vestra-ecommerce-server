import { Router } from "express";
import { FaqController } from "../controllers/faq.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", FaqController.list);
router.get("/:id", FaqController.getById);

router.post("/", requireAuth, requireRole("admin"), FaqController.create);
router.put("/:id", requireAuth, requireRole("admin"), FaqController.update);
router.delete("/:id", requireAuth, requireRole("admin"), FaqController.delete);

export default router;
