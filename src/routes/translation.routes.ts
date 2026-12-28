import { Router } from "express";
import { TranslationController } from "../controllers/translation.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", TranslationController.list);
router.get("/group", TranslationController.getGroup);
router.get("/:key", TranslationController.getByKey);

router.post(
  "/",
  requireAuth,
  requirePermission("site_settings", "create"),
  TranslationController.create,
);
router.put(
  "/bulk",
  requireAuth,
  requirePermission("site_settings", "update"),
  TranslationController.bulkUpdate,
);
router.put(
  "/:key",
  requireAuth,
  requirePermission("site_settings", "update"),
  TranslationController.updateByKey,
);
router.delete(
  "/:key",
  requireAuth,
  requirePermission("site_settings", "delete"),
  TranslationController.deleteByKey,
);

export default router;
