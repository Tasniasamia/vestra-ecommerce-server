import { Router } from "express";
import { CurrencyController } from "../controllers/currency.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", CurrencyController.list);
router.get("/default", CurrencyController.getDefault);
router.post("/convert", CurrencyController.convert);
router.get("/:code", CurrencyController.getByCode);

router.post(
  "/",
  requireAuth,
  requirePermission("site_settings", "create"),
  CurrencyController.create,
);
router.post(
  "/set-default",
  requireAuth,
  requirePermission("site_settings", "update"),
  CurrencyController.setDefault,
);
router.put(
  "/:id",
  requireAuth,
  requirePermission("site_settings", "update"),
  CurrencyController.update,
);
router.delete(
  "/:id",
  requireAuth,
  requirePermission("site_settings", "delete"),
  CurrencyController.delete,
);

export default router;
