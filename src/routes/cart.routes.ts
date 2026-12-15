import { Router } from "express";
import { CartController } from "../controllers/cart.controller";
import { requireAuth } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth);
router.get("/", CartController.get);
router.post("/items", CartController.addItem);
router.patch("/items/:itemId", CartController.updateItem);
router.delete("/items/:itemId", CartController.removeItem);
router.delete("/", CartController.clear);

export default router;
