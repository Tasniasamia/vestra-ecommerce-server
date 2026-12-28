import { Router } from "express";
import { LanguageController } from "../controllers/language.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", LanguageController.list);
router.get("/default", LanguageController.getDefault);
router.get("/:id", LanguageController.getById);

router.post(
  "/",
  requireAuth,
  requirePermission("site_settings", "create"),
  LanguageController.create,
);
router.post(
  "/set-default",
  requireAuth,
  requirePermission("site_settings", "update"),
  LanguageController.setDefault,
);
router.put(
  "/:id",
  requireAuth,
  requirePermission("site_settings", "update"),
  LanguageController.update,
);
router.delete(
  "/:id",
  requireAuth,
  requirePermission("site_settings", "delete"),
  LanguageController.delete,
);

export default router;
