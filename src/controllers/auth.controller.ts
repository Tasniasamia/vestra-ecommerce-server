import type { Request, Response } from "express";
import crypto from "crypto";
import { env } from "../config/env";
import { withTransaction } from "../config/db";
import { SalesmanModel } from "../models/salesman.model";
import { UserModel, toSafeUser } from "../models/user.model";
import { OtpModel } from "../models/otp.model";
import { TokenModel } from "../models/token.model";
import { PermissionModel } from "../models/permission.model";
import { HrmEmployeeModel } from "../models/hrm/employee.model";
import { HrmActivityModel } from "../models/hrm/activity.model";
import { HrmAuditService } from "../services/hrm/audit.service";
import { sendOtpEmail } from "../services/mail.service";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  comparePassword,
  generateOtp,
  getTokenExpiryMeta,
  hashPassword,
  sha256,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../utils/crypto";
import {
  listUsersQuerySchema,
  type ForgotPasswordInput,
  type LoginInput,
  type RefreshInput,
  type RegisterInput,
  type ResendOtpInput,
  type ResetPasswordInput,
  type UpdateMeInput,
  type UpdateMemberInput,
  type UpdatePasswordInput,
  type VerifyOtpInput,
} from "../validators/auth.validator";
import type { OtpPurpose, UserRecord } from "../types";

const MAX_OTP_ATTEMPTS = 5;

async function getOtpCooldownRemainingSeconds(email: string, purpose: OtpPurpose): Promise<number> {
  const latest = await OtpModel.findLatestByEmailAndPurpose(email, purpose);
  if (!latest) return 0;

  const elapsedSeconds = Math.floor((Date.now() - new Date(latest.created_at).getTime()) / 1000);
  const remaining = env.OTP_RESEND_COOLDOWN_SECONDS - elapsedSeconds;
  return remaining > 0 ? remaining : 0;
}

export async function issueAndSendOtp(
  user: UserRecord,
  purpose: OtpPurpose,
  options: { enforceCooldown?: boolean } = {},
) {
  const recipientEmail = user.email.trim().toLowerCase();

  if (options.enforceCooldown) {
    const remaining = await getOtpCooldownRemainingSeconds(recipientEmail, purpose);
    if (remaining > 0) {
      throw new AppError(
        `Please wait ${remaining} seconds before requesting a new OTP.`,
        429,
        { retryAfterSeconds: remaining },
      );
    }
  }

  await OtpModel.invalidatePending(recipientEmail, purpose);
  const otp = generateOtp();
  await OtpModel.create({
    userId: user.id,
    email: recipientEmail,
    otpHash: sha256(otp),
    purpose,
    expiresMinutes: env.OTP_EXPIRES_MINUTES,
  });
  await sendOtpEmail(recipientEmail, user.full_name, otp, purpose);
}

async function validateOtpOrThrow(
  email: string,
  otp: string,
  purpose: OtpPurpose,
  options: { consume?: boolean } = { consume: true },
) {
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
  if (options.consume !== false) {
    await OtpModel.markConsumed(record.id);
  }
  return record;
}

async function issueAuthSession(
  user: UserRecord,
  req: Request,
  options: { sessionId?: string; rotateSession?: boolean } = {},
) {
  const sessionId = options.sessionId || crypto.randomUUID();
  const payload = { sub: user.id, email: user.email, role: user.role, sid: sessionId };
  const accessToken = signAccessToken(payload);
  const refreshToken = signRefreshToken(payload);

  const accessMeta = getTokenExpiryMeta(accessToken);
  const refreshMeta = getTokenExpiryMeta(refreshToken);
  const refreshTokenHash = sha256(refreshToken);

  await TokenModel.save({
    userId: user.id,
    tokenHash: refreshTokenHash,
    userAgent: req.headers["user-agent"],
    ipAddress: req.ip,
    expiresDays: Math.max(1, Math.ceil(refreshMeta.expiresIn / 86400)),
  });

  // Track login session duration and active usage separately.
  try {
    const employee =
      user.role === "employee" ? await HrmEmployeeModel.findByUserId(user.id) : null;
    if (options.rotateSession && options.sessionId) {
      await HrmActivityModel.rotateSessionToken({
        sessionId,
        userId: user.id,
        newRefreshTokenHash: refreshTokenHash,
        employeeId: employee?.id ?? null,
        ipAddress: req.ip ?? null,
        userAgent: req.headers["user-agent"] ? String(req.headers["user-agent"]) : null,
      });
    } else {
      await HrmActivityModel.createSession({
        id: sessionId,
        userId: user.id,
        employeeId: employee?.id ?? null,
        refreshTokenHash,
        ipAddress: req.ip ?? null,
        userAgent: req.headers["user-agent"] ? String(req.headers["user-agent"]) : null,
      });
    }
  } catch (err) {
    console.error(
      "Failed to record login activity session:",
      err instanceof Error ? err.message : err,
    );
  }

  const permissions =
    user.role === "employee" ? await PermissionModel.listByUser(user.id) : [];

  return {
    sessionId,
    accessToken,
    refreshToken,
    accessTokenExpiresIn: accessMeta.expiresIn,
    accessTokenExpiresAt: accessMeta.expiresAt,
    refreshTokenExpiresIn: refreshMeta.expiresIn,
    refreshTokenExpiresAt: refreshMeta.expiresAt,
    user: toSafeUser(user),
    permissions,
  };
}

export const AuthController = {
  /** Register new account (bcrypt hash stored in Neon) + send 6-digit OTP to the registered email */
  register: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as RegisterInput;
    const existing = await UserModel.findByEmail(body.email);

    if (existing && existing.is_verified) {
      throw new AppError("An account with this email already exists.", 409);
    }

    // Resolve the referring salesman before creating the account. Existing
    // customers never receive a new attribution; only brand-new registrations
    // are eligible, and the attribution is only counted after email verification.
    const referralCode = body.referral_code?.trim();
    let referringSalesman: Awaited<ReturnType<typeof SalesmanModel.findSalesmanByReferralCode>> = null;
    if (referralCode && !existing) {
      referringSalesman = await SalesmanModel.findSalesmanByReferralCode(referralCode);
      if (!referringSalesman) {
        throw new AppError("Invalid or inactive referral code.", 400);
      }
    }

    let user: UserRecord;
    if (existing && !existing.is_verified) {
      const remaining = await getOtpCooldownRemainingSeconds(existing.email, "register");
      if (remaining > 0) {
        throw new AppError(
          `A verification OTP was already sent. Please wait ${remaining} seconds before requesting a new one.`,
          429,
          { retryAfterSeconds: remaining },
        );
      }
      const passwordHash = await hashPassword(body.password);
      await UserModel.updatePassword(existing.id, passwordHash);
      const updated = await UserModel.updateProfile(existing.id, {
        fullName: body.full_name,
        phone: body.phone ?? existing.phone,
      });
      user = updated ?? existing;
    } else {
      const passwordHash = await hashPassword(body.password);
      const salesman = referringSalesman;
      user = await withTransaction(async (client) => {
        const created = await UserModel.create(
          {
            fullName: body.full_name,
            email: body.email,
            passwordHash,
            phone: body.phone,
          },
          client,
        );
        if (salesman) {
          await SalesmanModel.createPendingAttribution(client, {
            customerUserId: created.id,
            salesmanEmployeeId: salesman.id,
            method: "referral_link",
            referralCode: salesman.salesman_referral_code,
          });
        }
        return created;
      });
    }

    await issueAndSendOtp(user, "register");

    return res.status(201).json({
      success: true,
      message: "Registration successful. A 6-digit verification OTP has been sent to your email.",
      data: {
        email: user.email,
        requiresVerification: true,
        expiresInMinutes: env.OTP_EXPIRES_MINUTES,
        resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
        referral_applied: Boolean(referringSalesman && !existing),
      },
    });
  }),

  /**
   * Verify OTP for two reasons:
   * - registration / register: marks user verified so they can log in fresh
   * - reset_password / password_reset: validates OTP without consuming so /reset-password can complete
   */
  verifyOtp: asyncHandler(async (req: Request, res: Response) => {
    const { email, otp, purpose } = req.body as VerifyOtpInput;

    if (purpose === "password_reset") {
      await validateOtpOrThrow(email, otp, "password_reset", { consume: false });
      return res.status(200).json({
        success: true,
        message: "OTP verified. You may now reset your password.",
        data: {
          email,
          reason: "reset_password",
          verified: true,
        },
      });
    }

    const otpRecord = await validateOtpOrThrow(email, otp, "register", { consume: true });
    const user = await UserModel.markVerified(otpRecord.user_id);
    // A referral attribution only becomes effective once the customer verifies
    // their email; pending rows never count in performance metrics.
    await SalesmanModel.markAttributionVerified(undefined, user.id);
    // Successful verification completes the login flow: update last login,
    // issue tokens and permissions (used for admin-created employee first login).
    await UserModel.updateLastLogin(user.id);
    const freshUser = (await UserModel.findById(user.id)) ?? user;
    const session = await issueAuthSession(freshUser, req);
    const employee =
      freshUser.role === "employee" ? await HrmEmployeeModel.findByUserId(freshUser.id) : null;
    await HrmAuditService.record({
      actorUserId: freshUser.id,
      actorEmployeeId: employee?.id ?? null,
      actorName: freshUser.full_name,
      actorEmail: freshUser.email,
      action: "auth.login",
      entityType: "session",
      entityId: session.sessionId,
      metadata: { session_id: session.sessionId, via: "otp_verification" },
      ipAddress: req.ip ?? null,
      userAgent: req.headers["user-agent"] ? String(req.headers["user-agent"]) : null,
    });

    return res.status(200).json({
      success: true,
      message: "Email verified successfully.",
      data: {
        ...session,
        email: freshUser.email,
        reason: "registration",
        verified: true,
        requiresVerification: false,
      },
    });
  }),

  /** Resend OTP for registration or reset_password with strict 2-minute cooldown */
  resendOtp: asyncHandler(async (req: Request, res: Response) => {
    const { email, purpose } = req.body as ResendOtpInput;
    const user = await UserModel.findByEmail(email);

    if (!user) {
      throw new AppError("No account found for this email.", 404);
    }
    if (purpose === "register" && user.is_verified) {
      throw new AppError("This account is already verified.", 400);
    }

    await issueAndSendOtp(user, purpose, { enforceCooldown: true });

    return res.status(200).json({
      success: true,
      message: "A fresh 6-digit verification code has been sent to your email.",
      data: {
        email: user.email,
        reason: purpose === "register" ? "registration" : "reset_password",
        expiresInMinutes: env.OTP_EXPIRES_MINUTES,
        resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
      },
    });
  }),

  /** Login with email & password -> redirect unverified users to /verify-otp, else return tokens + timers */
  login: asyncHandler(async (req: Request, res: Response) => {
    const { email, password } = req.body as LoginInput;
    const user = await UserModel.findByEmail(email);

    if (!user || !(await comparePassword(password, user.password_hash))) {
      throw new AppError("Invalid email or password.", 401);
    }
    if (!user.is_active) {
      throw new AppError("Your account has been deactivated. Contact support.", 403);
    }
    if (!user.is_verified) {
      const remaining = await getOtpCooldownRemainingSeconds(user.email, "register");
      if (remaining === 0) {
        await issueAndSendOtp(user, "register");
      }
      return res.status(403).json({
        success: false,
        message:
          remaining === 0
            ? "Email is not verified. A verification OTP has been sent to your email."
            : "Email is not verified. Please verify using the OTP sent to your email.",
        data: {
          email: user.email,
          requiresVerification: true,
          resendCooldownSeconds: remaining > 0 ? remaining : env.OTP_RESEND_COOLDOWN_SECONDS,
        },
      });
    }

    await UserModel.updateLastLogin(user.id);
    const session = await issueAuthSession(user, req);
    const employee =
      user.role === "employee" ? await HrmEmployeeModel.findByUserId(user.id) : null;
    await HrmAuditService.record({
      actorUserId: user.id,
      actorEmployeeId: employee?.id ?? null,
      actorName: user.full_name,
      actorEmail: user.email,
      action: "auth.login",
      entityType: "session",
      entityId: session.sessionId,
      metadata: { session_id: session.sessionId },
      ipAddress: req.ip ?? null,
      userAgent: req.headers["user-agent"] ? String(req.headers["user-agent"]) : null,
    });

    return res.status(200).json({
      success: true,
      message: "Logged in successfully.",
      data: session,
    });
  }),

  /** Rotate refresh token & issue new access + refresh tokens with exact expiry timers */
  refresh: asyncHandler(async (req: Request, res: Response) => {
    const { refreshToken } = req.body as RefreshInput;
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
    const session = await issueAuthSession(user, req, {
      sessionId: decoded.sid,
      rotateSession: Boolean(decoded.sid),
    });

    return res.status(200).json({
      success: true,
      message: "Session refreshed.",
      data: session,
    });
  }),

  /** Revoke current refresh token and close the tracked activity session */
  logout: asyncHandler(async (req: Request, res: Response) => {
    const { refreshToken } = req.body as RefreshInput;
    const tokenHash = sha256(refreshToken);
    await TokenModel.revoke(tokenHash);
    try {
      const closed = await HrmActivityModel.closeSessionByTokenHash(tokenHash, "logout");
      if (closed) {
        const durationSeconds = Math.max(
          0,
          Math.floor(
            (new Date(closed.logout_at ?? new Date()).getTime() -
              new Date(closed.login_at).getTime()) /
              1000,
          ),
        );
        await HrmAuditService.record({
          actorUserId: closed.user_id,
          actorEmployeeId: closed.employee_id,
          action: "auth.logout",
          entityType: "session",
          entityId: closed.id,
          metadata: {
            session_id: closed.id,
            duration_seconds: durationSeconds,
            active_seconds: closed.active_seconds,
          },
          ipAddress: req.ip ?? null,
          userAgent: req.headers["user-agent"] ? String(req.headers["user-agent"]) : null,
        });
      }
    } catch (err) {
      console.error("Failed to close activity session:", err instanceof Error ? err.message : err);
    }
    return res.status(200).json({
      success: true,
      message: "Logged out successfully.",
    });
  }),

  /**
   * Active usage heartbeat. The frontend sends this only while the user is
   * actively interacting; session duration is tracked separately from login/logout.
   */
  heartbeat: asyncHandler(async (req: Request, res: Response) => {
    const sessionId = req.user?.sid;
    if (!sessionId || !req.user) {
      return res.status(200).json({ success: true, data: { tracked: false } });
    }
    const active = (req.body as { active?: boolean } | undefined)?.active !== false;
    const session = await HrmActivityModel.touchSession({
      sessionId,
      userId: req.user.sub,
      active,
    });
    return res.status(200).json({
      success: true,
      data: {
        tracked: Boolean(session),
        session_id: sessionId,
        active_seconds: session?.active_seconds ?? null,
        last_seen_at: session?.last_seen_at ?? null,
      },
    });
  }),

  /** Current authenticated user + HRM permissions */
  me: asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.user!.sub);
    if (!user) throw new AppError("User not found.", 404);
    const permissions =
      user.role === "employee" ? await PermissionModel.listByUser(user.id) : [];
    const employee =
      user.role === "employee" ? await HrmEmployeeModel.findByUserId(user.id) : null;

    return res.status(200).json({
      success: true,
      data: {
        user: toSafeUser(user),
        permissions,
        employee,
      },
    });
  }),

  /** Update current authenticated user's profile */
  updateMe: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as UpdateMeInput;
    const updated = await UserModel.updateProfile(req.user!.sub, body);
    if (!updated) throw new AppError("User not found.", 404);

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully.",
      data: { user: toSafeUser(updated) },
    });
  }),

  /** Update password for authenticated user (requires old_password + new_password) */
  updatePassword: asyncHandler(async (req: Request, res: Response) => {
    const { old_password, new_password } = req.body as UpdatePasswordInput;
    const user = await UserModel.findById(req.user!.sub);
    if (!user) throw new AppError("User not found.", 404);

    const isMatch = await comparePassword(old_password, user.password_hash);
    if (!isMatch) {
      throw new AppError("Old password is incorrect.", 400);
    }
    if (old_password === new_password) {
      throw new AppError("New password must be different from your old password.", 400);
    }

    const newHash = await hashPassword(new_password);
    await UserModel.updatePassword(user.id, newHash);
    await TokenModel.revokeAllForUser(user.id);
    await HrmActivityModel.closeSessionsForUser(user.id, "admin").catch(() => undefined);

    return res.status(200).json({
      success: true,
      message: "Password updated successfully. Please log in again with your new password.",
    });
  }),

  /** Request password reset OTP (with 2-minute cooldown) */
  forgotPassword: asyncHandler(async (req: Request, res: Response) => {
    const { email } = req.body as ForgotPasswordInput;
    const user = await UserModel.findByEmail(email);
    if (user && user.is_active) {
      await issueAndSendOtp(user, "password_reset", { enforceCooldown: true });
    }
    return res.status(200).json({
      success: true,
      message: "If an account exists for that email, a password reset OTP has been sent.",
      data: {
        email,
        resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
      },
    });
  }),

  /** Verify password reset OTP & update password */
  resetPassword: asyncHandler(async (req: Request, res: Response) => {
    const { email, otp, new_password } = req.body as ResetPasswordInput;
    const otpRecord = await validateOtpOrThrow(email, otp, "password_reset", { consume: true });

    const hash = await hashPassword(new_password);
    await UserModel.updatePassword(otpRecord.user_id, hash);
    await TokenModel.revokeAllForUser(otpRecord.user_id);

    return res.status(200).json({
      success: true,
      message: "Password reset successfully. Please log in with your new password.",
    });
  }),

  /** Admin: list all users with optional role/search filters & pagination */
  getAllUsers: asyncHandler(async (req: Request, res: Response) => {
    const filters = listUsersQuerySchema.parse(req.query);
    const { users, total } = await UserModel.listAll(filters);

    return res.status(200).json({
      success: true,
      data: {
        users: users.map(toSafeUser),
        pagination: {
          page: filters.page,
          limit: filters.limit,
          total,
          totalPages: Math.ceil(total / filters.limit),
        },
      },
    });
  }),

  /** Admin: get single user by ID */
  getUserById: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const user = await UserModel.findById(id);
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

  /** Admin: update a member's profile, role, active or verified status */
  updateMember: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as UpdateMemberInput;

    const existing = await UserModel.findById(id);
    if (!existing) throw new AppError("User not found.", 404);

    if (
      id === req.user!.sub &&
      ((body.role !== undefined && body.role !== existing.role) || body.isActive === false)
    ) {
      throw new AppError("You cannot change your own role or deactivate your own account.", 400);
    }

    const updated = await UserModel.updateByAdmin(id, body);
    if (!updated) throw new AppError("User not found.", 404);

    const roleChanged = body.role !== undefined && body.role !== existing.role;
    const activeChanged = body.isActive !== undefined && body.isActive !== existing.is_active;
    if (roleChanged || activeChanged || body.isActive === false) {
      await TokenModel.revokeAllForUser(id);
      await HrmActivityModel.closeSessionsForUser(id, "admin").catch(() => undefined);
    }

    await HrmAuditService.record(
      HrmAuditService.fromRequest(req, {
        action: "user.member_updated",
        entityType: "user",
        entityId: id,
        oldValues: { role: existing.role, is_active: existing.is_active, is_verified: existing.is_verified },
        newValues: { role: updated.role, is_active: updated.is_active, is_verified: updated.is_verified },
        metadata: { role_changed: roleChanged, active_changed: activeChanged },
      }),
    );

    const permissions =
      updated.role === "employee" ? await PermissionModel.listByUser(updated.id) : [];

    return res.status(200).json({
      success: true,
      message: "User updated successfully.",
      data: { user: toSafeUser(updated), permissions },
    });
  }),

  /** Admin: delete a user by ID */
  deleteUser: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    if (id === req.user!.sub) {
      throw new AppError("You cannot delete your own account.", 400);
    }

    const deleted = await UserModel.deleteById(id);
    if (!deleted) throw new AppError("User not found.", 404);

    return res.status(200).json({
      success: true,
      message: "User deleted successfully.",
    });
  }),
};
