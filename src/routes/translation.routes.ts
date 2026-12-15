import { Router } from "express";
import { TranslationController } from "../controllers/translation.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", TranslationController.list);
router.get("/group", TranslationController.getGroup);
router.get("/:key", TranslationController.getByKey);

router.post("/", requireAuth, requireRole("admin"), TranslationController.create);
router.put("/bulk", requireAuth, requireRole("admin"), TranslationController.bulkUpdate);
router.put("/:key", requireAuth, requireRole("admin"), TranslationController.updateByKey);
router.delete("/:key", requireAuth, requireRole("admin"), TranslationController.deleteByKey);

export default router;
