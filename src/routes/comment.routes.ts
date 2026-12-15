import { Router } from "express";
import { ProductInteractionController } from "../controllers/product-interaction.controller";
import { requireAuth } from "../middlewares/auth.middleware";

const router = Router();

router.put("/:id", requireAuth, ProductInteractionController.updateComment);
router.delete("/:id", requireAuth, ProductInteractionController.deleteComment);

export default router;
