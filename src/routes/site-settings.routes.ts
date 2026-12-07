import { Router } from "express";
import { SiteSettingsController } from "../controllers/site-settings.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", SiteSettingsController.getPublic);
router.get("/admin", requireAuth, requireRole("admin"), SiteSettingsController.getAdmin);
router.put("/", requireAuth, requireRole("admin"), SiteSettingsController.upsert);
router.post("/", requireAuth, requireRole("admin"), SiteSettingsController.upsert);

router.get("/pages/:slug", SiteSettingsController.getPage);
router.put("/pages/:slug", requireAuth, requireRole("admin"), SiteSettingsController.upsertPage);

export default router;
