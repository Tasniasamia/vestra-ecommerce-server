import { Router } from "express";
import { OrderController } from "../controllers/order.controller";
import { requireAuth } from "../middlewares/auth.middleware";

const router = Router();

router.use(requireAuth);
router.post("/checkout", OrderController.checkout);
router.post("/confirm-payment", OrderController.confirmPayment);
router.get("/mine", OrderController.myOrders);
router.get("/:idOrNumber", OrderController.getOne);

export default router;
