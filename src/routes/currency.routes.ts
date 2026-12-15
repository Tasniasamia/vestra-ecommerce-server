import { Router } from "express";
import { CurrencyController } from "../controllers/currency.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.get("/", CurrencyController.list);
router.get("/default", CurrencyController.getDefault);
router.post("/convert", CurrencyController.convert);
router.get("/:code", CurrencyController.getByCode);

router.post("/", requireAuth, requireRole("admin"), CurrencyController.create);
router.post("/set-default", requireAuth, requireRole("admin"), CurrencyController.setDefault);
router.put("/:id", requireAuth, requireRole("admin"), CurrencyController.update);
router.delete("/:id", requireAuth, requireRole("admin"), CurrencyController.delete);

export default router;
