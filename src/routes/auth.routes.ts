import { Router } from "express";
import { AuthController } from "../controllers/auth.controller";
import { requireAuth } from "../middlewares/auth.middleware";

const router = Router();

// Registration + Email OTP Verification
router.post("/register", AuthController.register);
router.post("/verify-email", AuthController.verifyEmail);
router.post("/resend-otp", AuthController.resendOtp);

// Two-Step Login + Token Management
router.post("/login", AuthController.login);
router.post("/verify-login-otp", AuthController.verifyLoginOtp);
router.post("/refresh", AuthController.refresh);
router.post("/logout", AuthController.logout);

// Password Reset via Email OTP
router.post("/forgot-password", AuthController.forgotPassword);
router.post("/reset-password", AuthController.resetPassword);

// Authenticated User Profile & 2FA Settings
router.get("/me", requireAuth, AuthController.me);
router.patch("/2fa", requireAuth, AuthController.toggleTwoFactor);

export default router;
