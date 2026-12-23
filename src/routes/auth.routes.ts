import { Router } from "express";
import { AuthController } from "../controllers/auth.controller";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";
import {
  forgotPasswordBodySchema,
  listUsersQuerySchema,
  loginBodySchema,
  refreshBodySchema,
  registerBodySchema,
  resendOtpBodySchema,
  resetPasswordBodySchema,
  updateMeBodySchema,
  updateMemberBodySchema,
  updatePasswordBodySchema,
  uuidParamSchema,
  validateRequest,
  verifyOtpBodySchema,
} from "../validators/auth.validator";

const router = Router();

// Registration + OTP Verification (registration & reset_password)
router.post("/register", validateRequest({ body: registerBodySchema }), AuthController.register);
router.post("/verify-otp", validateRequest({ body: verifyOtpBodySchema }), AuthController.verifyOtp);
router.post("/resend-otp", validateRequest({ body: resendOtpBodySchema }), AuthController.resendOtp);

// Login + Token Management
router.post("/login", validateRequest({ body: loginBodySchema }), AuthController.login);
router.post("/refresh", validateRequest({ body: refreshBodySchema }), AuthController.refresh);
router.post("/logout", validateRequest({ body: refreshBodySchema }), AuthController.logout);

// Password Reset via Email OTP
router.post(
  "/forgot-password",
  validateRequest({ body: forgotPasswordBodySchema }),
  AuthController.forgotPassword,
);
router.post(
  "/reset-password",
  validateRequest({ body: resetPasswordBodySchema }),
  AuthController.resetPassword,
);

// Authenticated User Profile & Password
router.post("/heartbeat", requireAuth, AuthController.heartbeat);
router.get("/me", requireAuth, AuthController.me);
router.patch("/me", requireAuth, validateRequest({ body: updateMeBodySchema }), AuthController.updateMe);
router.patch(
  "/update-password",
  requireAuth,
  validateRequest({ body: updatePasswordBodySchema }),
  AuthController.updatePassword,
);

// Admin User Management
router.get(
  "/all",
  requireAuth,
  requireRole("admin"),
  validateRequest({ query: listUsersQuerySchema }),
  AuthController.getAllUsers,
);
router.patch(
  "/members/:id",
  requireAuth,
  requireRole("admin"),
  validateRequest({ params: uuidParamSchema, body: updateMemberBodySchema }),
  AuthController.updateMember,
);
router.get(
  "/:id",
  requireAuth,
  requireRole("admin"),
  validateRequest({ params: uuidParamSchema }),
  AuthController.getUserById,
);
router.delete(
  "/:id",
  requireAuth,
  requireRole("admin"),
  validateRequest({ params: uuidParamSchema }),
  AuthController.deleteUser,
);

export default router;
