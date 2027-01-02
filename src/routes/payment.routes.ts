import { Router } from "express";
import { PaymentController } from "../controllers/payment.controller";
import { requireAuth, requirePermission } from "../middlewares/auth.middleware";

const router = Router();

// Webhooks (no auth — verified by signature / SSLCommerz validation)
router.post("/webhook/stripe", PaymentController.stripeWebhook);
router.post("/webhook/sslcommerz", PaymentController.sslCommerzIpn);

// Checkout & payment queries (auth)
router.post("/checkout", requireAuth, PaymentController.checkout);
router.get("/", requireAuth, PaymentController.myPayments);
router.get("/revenue", requireAuth, requirePermission("orders", "view"), PaymentController.revenueOverview);
router.get("/admin", requireAuth, requirePermission("orders", "view"), PaymentController.listAdmin);
router.get("/user", requireAuth, PaymentController.listUser);
router.get("/verify-session", PaymentController.verifyStripeSession);
router.get("/verify-sslcommerz", PaymentController.verifySslCommerzSession);
router.get("/transaction/:transaction_id", requireAuth, PaymentController.getByTransactionId);
router.get("/:id", requireAuth, PaymentController.getById);

export default router;
