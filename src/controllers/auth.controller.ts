import type { Request, Response } from "express";
import { z } from "zod";
import { env } from "../config/env";
import { UserModel, toSafeUser } from "../models/user.model";
import { OtpModel } from "../models/otp.model";
import { TokenModel } from "../models/token.model";
import { PermissionModel } from "../models/permission.model";
import { sendOtpEmail } from "../services/mail.service";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  comparePassword,
  generateOtp,
  hashPassword,
  sha256,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../utils/crypto";
import type { OtpPurpose, UserRecord } from "../types";

const MAX_OTP_ATTEMPTS = 5;

const registerSchema = z.object({
  full_name: z.string().trim().min(2, "Full name must be at least 2 characters").max(160),
  email: z.string().trim().email("Valid email address is required"),
  password: z.string().min(8, "Password must be at least 8 characters").max(128),
  phone: z.string().trim().max(40).optional(),
});

const verifyOtpSchema = z.object({
  email: z.string().trim().email(),
  otp: z.string().trim().regex(/^\d{6}$/, "OTP must be a 6-digit code"),
});

const resendOtpSchema = z.object({
  email: z.string().trim().email(),
  purpose: z.enum(["register", "login_2fa", "password_reset"]).default("register"),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1, "Password is required"),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1, "refreshToken is required"),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email(),
});

const resetPasswordSchema = z.object({
  email: z.string().trim().email(),
  otp: z.string().trim().regex(/^\d{6}$/, "OTP must be a 6-digit code"),
  new_password: z.string().min(8, "New password must be at least 8 characters").max(128),
});

const toggle2faSchema = z.object({
  enabled: z.boolean(),
});

async function issueAndSendOtp(user: UserRecord, purpose: OtpPurpose) {
  await OtpModel.invalidatePending(user.email, purpose);
  const otp = generateOtp();
  await OtpModel.create({
    userId: user.id,
    email: user.email,
    otpHash: sha256(otp),
    purpose,
    expiresMinutes: env.OTP_EXPIRES_MINUTES,
  });
  await sendOtpEmail(user.email, user.full_name, otp, purpose);
}

async function validateOtpOrThrow(email: string, otp: string, purpose: OtpPurpose) {
  const record = await OtpModel.findLatestActive(email, purpose);
  if (!record) {
    throw new AppError("No active verification code found. Please request a new OTP.", 400);
  }
  if (record.attempts >= MAX_OTP_ATTEMPTS) {
    await OtpModel.markConsumed(record.id);
    throw new AppError("Too many failed attempts. Please request a new OTP.", 429);
  }
  if (new Date(record.expires_at).getTime() < Date.now()) {
    await OtpModel.markConsumed(record.id);
    throw new AppError("Verification code has expired. Please request a new OTP.", 400);
  }
  if (sha256(otp) !== record.otp_hash) {
    await OtpModel.incrementAttempts(record.id);
    throw new AppError("Invalid verification code.", 400);
  }
  await OtpModel.markConsumed(record.id);
  return record;
}

async function issueAuthSession(user: UserRecord, req: Request) {
  const payload = { sub: user.id, email: user.email, role: user.role };
  const accessToken = signAccessToken(payload);
  const refreshToken = signRefreshToken(payload);

  await TokenModel.save({
    userId: user.id,
    tokenHash: sha256(refreshToken),
    userAgent: req.headers["user-agent"],
    ipAddress: req.ip,
  });

  const permissions =
    user.role === "employee" ? await PermissionModel.listByUser(user.id) : [];

  return {
    accessToken,
    refreshToken,
    user: toSafeUser(user),
    permissions,
  };
}

export const AuthController = {
  /** Step 1 of Registration: create account + email 6-digit OTP */
  register: asyncHandler(async (req: Request, res: Response) => {
    const body = registerSchema.parse(req.body);
    const existing = await UserModel.findByEmail(body.email);

    if (existing && existing.is_verified) {
      throw new AppError("An account with this email already exists.", 409);
    }

    let user: UserRecord;
    if (existing && !existing.is_verified) {
      const passwordHash = await hashPassword(body.password);
      await UserModel.updatePassword(existing.id, passwordHash);
      user = existing;
    } else {
      const passwordHash = await hashPassword(body.password);
      user = await UserModel.create({
        fullName: body.full_name,
        email: body.email,
        passwordHash,
        phone: body.phone,
      });
    }

    await issueAndSendOtp(user, "register");

    return res.status(201).json({
      success: true,
      message: "Registration initiated. A 6-digit verification OTP has been sent to your email.",
      data: {
        email: user.email,
        requiresVerification: true,
        expiresInMinutes: env.OTP_EXPIRES_MINUTES,
      },
    });
  }),

  /** Step 2 of Registration: verify email OTP & issue session */
  verifyEmail: asyncHandler(async (req: Request, res: Response) => {
    const { email, otp } = verifyOtpSchema.parse(req.body);
    const otpRecord = await validateOtpOrThrow(email, otp, "register");

    const user = await UserModel.markVerified(otpRecord.user_id);
    await UserModel.updateLastLogin(user.id);
    const session = await issueAuthSession(user, req);

    return res.status(200).json({
      success: true,
      message: "Email verified successfully. Your account is now active.",
      data: session,
    });
  }),

  /** Resend OTP for register / login_2fa / password_reset */
  resendOtp: asyncHandler(async (req: Request, res: Response) => {
    const { email, purpose } = resendOtpSchema.parse(req.body);
    const user = await UserModel.findByEmail(email);

    if (!user) {
      throw new AppError("No account found for this email.", 404);
    }
    if (purpose === "register" && user.is_verified) {
      throw new AppError("This account is already verified.", 400);
    }

    await issueAndSendOtp(user, purpose);

    return res.status(200).json({
      success: true,
      message: "A fresh 6-digit verification code has been sent to your email.",
      data: { email: user.email, purpose, expiresInMinutes: env.OTP_EXPIRES_MINUTES },
    });
  }),

  /** Step 1 of Login: verify credentials -> send 2FA OTP email if enabled */
  login: asyncHandler(async (req: Request, res: Response) => {
    const { email, password } = loginSchema.parse(req.body);
    const user = await UserModel.findByEmail(email);

    if (!user || !(await comparePassword(password, user.password_hash))) {
      throw new AppError("Invalid email or password.", 401);
    }
    if (!user.is_active) {
      throw new AppError("Your account has been deactivated. Contact support.", 403);
    }
    if (!user.is_verified) {
      await issueAndSendOtp(user, "register");
      return res.status(403).json({
        success: false,
        message: "Email is not verified. A new verification OTP has been sent to your email.",
        data: { email: user.email, requiresVerification: true },
      });
    }

    if (user.two_factor_enabled) {
      await issueAndSendOtp(user, "login_2fa");
      return res.status(200).json({
        success: true,
        message: "Two-step verification required. A 6-digit OTP has been sent to your email.",
        data: {
          email: user.email,
          requiresTwoFactor: true,
          expiresInMinutes: env.OTP_EXPIRES_MINUTES,
        },
      });
    }

    await UserModel.updateLastLogin(user.id);
    const session = await issueAuthSession(user, req);

    return res.status(200).json({
      success: true,
      message: "Logged in successfully.",
      data: session,
    });
  }),

  /** Step 2 of Login: verify 2FA email OTP & issue session */
  verifyLoginOtp: asyncHandler(async (req: Request, res: Response) => {
    const { email, otp } = verifyOtpSchema.parse(req.body);
    const otpRecord = await validateOtpOrThrow(email, otp, "login_2fa");

    const user = await UserModel.findById(otpRecord.user_id);
    if (!user || !user.is_active) {
      throw new AppError("Account is unavailable.", 403);
    }

    await UserModel.updateLastLogin(user.id);
    const session = await issueAuthSession(user, req);

    return res.status(200).json({
      success: true,
      message: "Two-step verification complete. Logged in successfully.",
      data: session,
    });
  }),

  /** Rotate refresh token & issue new access + refresh tokens */
  refresh: asyncHandler(async (req: Request, res: Response) => {
    const { refreshToken } = refreshSchema.parse(req.body);
    let decoded;
    try {
      decoded = verifyRefreshToken(refreshToken);
    } catch {
      throw new AppError("Invalid or expired refresh token.", 401);
    }

    const tokenHash = sha256(refreshToken);
    const stored = await TokenModel.findValid(tokenHash);
    if (!stored) {
      throw new AppError("Refresh token has been revoked or expired.", 401);
    }

    const user = await UserModel.findById(decoded.sub);
    if (!user || !user.is_active) {
      throw new AppError("Account is unavailable.", 403);
    }

    await TokenModel.revoke(tokenHash);
    const session = await issueAuthSession(user, req);

    return res.status(200).json({
      success: true,
      message: "Session refreshed.",
      data: session,
    });
  }),

  /** Revoke current refresh token */
  logout: asyncHandler(async (req: Request, res: Response) => {
    const { refreshToken } = refreshSchema.parse(req.body);
    await TokenModel.revoke(sha256(refreshToken));
    return res.status(200).json({
      success: true,
      message: "Logged out successfully.",
    });
  }),

  /** Current authenticated user + HRM permissions */
  me: asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.user!.sub);
    if (!user) throw new AppError("User not found.", 404);
    const permissions =
      user.role === "employee" ? await PermissionModel.listByUser(user.id) : [];

    return res.status(200).json({
      success: true,
      data: {
        user: toSafeUser(user),
        permissions,
      },
    });
  }),

  /** Enable or disable Two-Step Login OTP */
  toggleTwoFactor: asyncHandler(async (req: Request, res: Response) => {
    const { enabled } = toggle2faSchema.parse(req.body);
    const updated = await UserModel.setTwoFactor(req.user!.sub, enabled);
    return res.status(200).json({
      success: true,
      message: `Two-step authentication ${enabled ? "enabled" : "disabled"}.`,
      data: { user: toSafeUser(updated) },
    });
  }),

  /** Request password reset OTP */
  forgotPassword: asyncHandler(async (req: Request, res: Response) => {
    const { email } = forgotPasswordSchema.parse(req.body);
    const user = await UserModel.findByEmail(email);
    if (user && user.is_active) {
      await issueAndSendOtp(user, "password_reset");
    }
    return res.status(200).json({
      success: true,
      message: "If an account exists for that email, a password reset OTP has been sent.",
    });
  }),

  /** Verify password reset OTP & update password */
  resetPassword: asyncHandler(async (req: Request, res: Response) => {
    const { email, otp, new_password } = resetPasswordSchema.parse(req.body);
    const otpRecord = await validateOtpOrThrow(email, otp, "password_reset");

    const hash = await hashPassword(new_password);
    await UserModel.updatePassword(otpRecord.user_id, hash);
    await TokenModel.revokeAllForUser(otpRecord.user_id);

    return res.status(200).json({
      success: true,
      message: "Password reset successfully. Please log in with your new password.",
    });
  }),
};
