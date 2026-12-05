import { Router } from "express";
import { pool } from "../config/db";
import authRoutes from "./auth.routes";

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

export default router;
