import nodemailer from "nodemailer";
import { env } from "../config/env";
import type { OtpPurpose } from "../types";

const hasSmtpCredentials = Boolean(env.APP_USER && env.APP_PASSWORD);

const transporter = hasSmtpCredentials
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: {
        user: env.APP_USER,
        pass: env.APP_PASSWORD,
      },
    })
  : null;

const SUBJECT_MAP: Record<OtpPurpose, string> = {
  register: "Verify your VESTRA account — OTP Code",
  login_2fa: "VESTRA Two-Step Verification Code",
  password_reset: "Reset your VESTRA password — OTP Code",
};

const HEADING_MAP: Record<OtpPurpose, string> = {
  register: "Verify Your Email",
  login_2fa: "Two-Step Login Verification",
  password_reset: "Password Reset Code",
};

export async function sendOtpEmail(to: string, fullName: string, otp: string, purpose: OtpPurpose) {
  const subject = SUBJECT_MAP[purpose];
  const heading = HEADING_MAP[purpose];
  const html = `
    <div style="font-family: Inter, Helvetica, Arial, sans-serif; background: #DEE4E8; padding: 40px 20px; color: #18222D;">
      <div style="max-width: 480px; margin: 0 auto; background: #FFFFFF; border-radius: 12px; padding: 36px; border: 1px solid rgba(24,34,45,0.08);">
        <p style="margin: 0 0 24px; font-weight: 800; letter-spacing: 0.12em; font-size: 16px;">VESTRA</p>
        <h1 style="margin: 0 0 12px; font-size: 22px; font-weight: 500; color: #18222D;">${heading}</h1>
        <p style="margin: 0 0 24px; font-size: 14px; line-height: 1.6; color: #56616A;">
          Hello ${fullName}, use the one-time verification code below to continue. It expires in ${env.OTP_EXPIRES_MINUTES} minutes.
        </p>
        <div style="background: #F5F7F8; border-radius: 10px; padding: 20px; text-align: center; margin-bottom: 24px;">
          <span style="font-size: 32px; font-weight: 600; letter-spacing: 0.28em; color: #18222D;">${otp}</span>
        </div>
        <p style="margin: 0; font-size: 12px; color: #56616A;">
          If you did not request this code, you can safely ignore this email.
        </p>
      </div>
    </div>
  `;

  if (!transporter) {
    if (env.NODE_ENV === "development") {
      console.warn(
        `[SMTP NOT CONFIGURED] Set APP_USER & APP_PASSWORD in server/.env. Dev OTP for ${to} (${purpose}): ${otp}`,
      );
      return;
    }
    throw new Error("SMTP email service is not configured (missing APP_USER or APP_PASSWORD).");
  }

  await transporter.sendMail({
    from: `"${env.MAIL_FROM_NAME}" <${env.APP_USER}>`,
    to,
    subject,
    text: `VESTRA — ${heading}\n\nYour verification code is: ${otp}\nExpires in ${env.OTP_EXPIRES_MINUTES} minutes.`,
    html,
  });
}
