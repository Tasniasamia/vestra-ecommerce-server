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
      // Never let a stalled SMTP socket hold an API request open indefinitely.
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
    })
  : null;

const SUBJECT_MAP: Record<OtpPurpose, string> = {
  register: "Verify your VESTRA account — OTP Code",
  password_reset: "Reset your VESTRA password — OTP Code",
};

const HEADING_MAP: Record<OtpPurpose, string> = {
  register: "Verify Your Email",
  password_reset: "Password Reset Code",
};

export async function sendOtpEmail(to: string, fullName: string, otp: string, purpose: OtpPurpose) {
  const recipient = to.trim().toLowerCase();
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
      // Never write OTP codes to logs; only indicate configuration status.
      console.warn(
        `[SMTP NOT CONFIGURED] Email OTP for ${recipient} (${purpose}) was generated but not delivered. Configure APP_USER & APP_PASSWORD.`,
      );
      return;
    }
    throw new Error("SMTP email service is not configured (missing APP_USER or APP_PASSWORD).");
  }

  await transporter.sendMail({
    from: `"${env.MAIL_FROM_NAME}" <${env.APP_USER}>`,
    to: recipient,
    subject,
    text: `VESTRA — ${heading}\n\nYour verification code is: ${otp}\nExpires in ${env.OTP_EXPIRES_MINUTES} minutes.`,
    html,
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface HrmEmailInput {
  to: string;
  fullName?: string;
  subject: string;
  heading: string;
  lines: string[];
  actionUrl?: string;
  actionLabel?: string;
  footerNote?: string;
}

/** Generic transactional HRM email. Never pass secrets to logs. */
export async function sendHrmEmail(input: HrmEmailInput): Promise<void> {
  const recipient = input.to.trim().toLowerCase();
  const safeName = escapeHtml(input.fullName || "there");
  const safeHeading = escapeHtml(input.heading);
  const safeLines = input.lines.map((line) => escapeHtml(line));
  const safeActionLabel = escapeHtml(input.actionLabel || "Open");
  const safeActionUrl = input.actionUrl ? escapeHtml(input.actionUrl) : "";
  const safeFooter = escapeHtml(
    input.footerNote || "This is an automated message from VESTRA Atelier.",
  );

  const paragraphs = safeLines
    .map(
      (line) =>
        `<p style="margin: 0 0 14px; font-size: 14px; line-height: 1.65; color: #56616A;">${line}</p>`,
    )
    .join("");

  const actionBlock =
    safeActionUrl && input.actionUrl
      ? `<div style="margin: 26px 0 22px;">
           <a href="${safeActionUrl}" style="display: inline-block; background: #18222D; color: #FFFFFF; text-decoration: none; padding: 12px 22px; border-radius: 8px; font-size: 13px; font-weight: 600; letter-spacing: 0.02em;">${safeActionLabel}</a>
         </div>
         <p style="margin: 0 0 18px; font-size: 11px; line-height: 1.6; color: #8A949C; word-break: break-all;">${safeActionUrl}</p>`
      : "";

  const html = `
    <div style="font-family: Inter, Helvetica, Arial, sans-serif; background: #DEE4E8; padding: 40px 20px; color: #18222D;">
      <div style="max-width: 520px; margin: 0 auto; background: #FFFFFF; border-radius: 12px; padding: 36px; border: 1px solid rgba(24,34,45,0.08);">
        <p style="margin: 0 0 24px; font-weight: 800; letter-spacing: 0.12em; font-size: 16px;">VESTRA</p>
        <h1 style="margin: 0 0 16px; font-size: 21px; font-weight: 500; color: #18222D;">${safeHeading}</h1>
        <p style="margin: 0 0 18px; font-size: 14px; line-height: 1.6; color: #56616A;">Hello ${safeName},</p>
        ${paragraphs}
        ${actionBlock}
        <p style="margin: 0; padding-top: 18px; border-top: 1px solid rgba(24,34,45,0.08); font-size: 12px; line-height: 1.6; color: #56616A;">${safeFooter}</p>
      </div>
    </div>
  `;

  if (!transporter) {
    if (env.NODE_ENV === "development") {
      console.warn(
        `[SMTP NOT CONFIGURED] HRM email skipped for ${recipient} — ${input.subject}${
          input.actionUrl ? ` — link: ${input.actionUrl}` : ""
        }`,
      );
      return;
    }
    throw new Error("SMTP email service is not configured (missing APP_USER or APP_PASSWORD).");
  }

  await transporter.sendMail({
    from: `"${env.MAIL_FROM_NAME}" <${env.APP_USER}>`,
    to: recipient,
    subject: input.subject,
    text: `VESTRA — ${input.heading}\n\nHello ${input.fullName || "there"},\n\n${input.lines.join("\n\n")}${input.actionUrl ? `\n\n${input.actionLabel || "Open"}: ${input.actionUrl}` : ""}\n\n${input.footerNote || "This is an automated message from VESTRA Atelier."}`,
    html,
  });
}
