import { Router } from "express";
import { FaqController } from "../controllers/faq.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", FaqController.list);
router.get("/:id", FaqController.getById);

router.post("/", requireAuth, requirePermission("faqs", "create"), FaqController.create);
router.put("/:id", requireAuth, requirePermission("faqs", "update"), FaqController.update);
router.delete("/:id", requireAuth, requirePermission("faqs", "delete"), FaqController.delete);

export default router;
