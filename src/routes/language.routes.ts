import { Router } from "express";
import { LanguageController } from "../controllers/language.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", LanguageController.list);
router.get("/default", LanguageController.getDefault);
router.get("/:id", LanguageController.getById);

router.post("/", requireAuth, requireRole("admin"), LanguageController.create);
router.post("/set-default", requireAuth, requireRole("admin"), LanguageController.setDefault);
router.put("/:id", requireAuth, requireRole("admin"), LanguageController.update);
router.delete("/:id", requireAuth, requireRole("admin"), LanguageController.delete);

export default router;
