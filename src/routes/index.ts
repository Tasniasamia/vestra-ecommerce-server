import { Router } from "express";
import { pool } from "../config/db";
import authRoutes from "./auth.routes";
import categoryRoutes from "./category.routes";
import commentRoutes from "./comment.routes";
import currencyRoutes from "./currency.routes";
import faqRoutes from "./faq.routes";
import imageComplianceRoutes from "./image-compliance.routes";
import imageStandardRoutes from "./image-standard.routes";
import languageRoutes from "./language.routes";
import lookRoutes from "./look.routes";
import mediaRoutes from "./media.routes";
import paymentMethodRoutes from "./payment-method.routes";
import productRoutes from "./product.routes";
import siteSettingsRoutes from "./site-settings.routes";
import translationRoutes from "./translation.routes";
import virtualTryOnRoutes from "./virtual-tryon.routes";
import cartRoutes from "./cart.routes";
import couponRoutes from "./coupon.routes";
import orderRoutes from "./order.routes";
import paymentRoutes from "./payment.routes";
import hrmRoutes from "./hrm.routes";
import salesmanRoutes, { adminSalesmanRouter } from "./salesman.routes";

const router = Router();

router.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({
      success: true,
      service: "vestra-ecommerce-api",
      database: "connected",
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({
      success: false,
      service: "vestra-ecommerce-api",
      database: "disconnected",
    });
  }
});

router.use("/auth", authRoutes);
router.use("/media", mediaRoutes);
router.use("/languages", languageRoutes);
router.use("/currencies", currencyRoutes);
router.use("/translations", translationRoutes);
router.use("/faqs", faqRoutes);
router.use("/cart", cartRoutes);
router.use("/coupons", couponRoutes);
router.use("/orders", orderRoutes);
router.use("/payments", paymentRoutes);
router.use("/hrm", hrmRoutes);
router.use("/salesman", salesmanRoutes);
router.use("/admin/salesmen", adminSalesmanRouter);
router.use("/payment-methods", paymentMethodRoutes);
router.use("/settings", siteSettingsRoutes);
router.use("/categories", categoryRoutes);
router.use("/products", productRoutes);
router.use("/looks", lookRoutes);
router.use("/comments", commentRoutes);
router.use("/image-standards", imageStandardRoutes);
router.use("/image-compliance", imageComplianceRoutes);
router.use("/virtual-tryon", virtualTryOnRoutes);

export default router;