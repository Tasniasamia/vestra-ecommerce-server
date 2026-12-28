import { Router } from "express";
import { SiteSettingsController } from "../controllers/site-settings.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", SiteSettingsController.getPublic);
router.get(
  "/admin",
  requireAuth,
  requirePermission("site_settings", "view"),
  SiteSettingsController.getAdmin,
);
router.put(
  "/",
  requireAuth,
  requirePermission("site_settings", "update"),
  SiteSettingsController.upsert,
);
router.post(
  "/",
  requireAuth,
  requirePermission("site_settings", "update"),
  SiteSettingsController.upsert,
);

router.get("/pages/:slug", SiteSettingsController.getPage);
router.put(
  "/pages/:slug",
  requireAuth,
  requirePermission("pages", "update"),
  SiteSettingsController.upsertPage,
);

export default router;
