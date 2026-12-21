import nodemailer from "nodemailer";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import {
  wrapEmailHtml,
  escapeHtml,
} from "./notificationTemplate.service.js";
import { OrganizationSettings } from "../../models/settings/organizationSettings.model.js";

export class EmailService {
  constructor() {
    this.transporter = null;
    this.initTransporter();
  }

  initTransporter() {
    if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) {
      const port = Number(env.SMTP_PORT) || 587;
      const isSecure = port === 465;

      this.transporter = nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: port,
        secure: isSecure,
        auth: {
          user: env.SMTP_USER,
          pass: env.SMTP_PASS,
        },
        tls: {
          rejectUnauthorized: false, // Prevents self-signed cert issues
        },
      });

      logger.info(
        `📧 EmailService initialized with SMTP host: ${env.SMTP_HOST}:${port} (secure: ${isSecure})`,
      );

      // Verify connection configuration on startup
      this.transporter.verify((error) => {
        if (error) {
          logger.error(
            `❌ [SMTP_VERIFY_FAILED] Could not connect to SMTP server: ${error.message}`,
          );
        } else {
          logger.info(
            `✅ [SMTP_VERIFIED] Connection to SMTP server established successfully. Ready to send emails.`,
          );
        }
      });
    } else {
      logger.info(
        "📧 EmailService initialized in Development Log mode (No SMTP_HOST configured). Emails will be logged to console.",
      );
    }
  }

  async sendMail({ to, subject, html, text }) {
    const fromAddress = env.EMAIL_FROM
      ? env.EMAIL_FROM
      : env.SMTP_USER
        ? `Saloon ERP <${env.SMTP_USER}>`
        : "Saloon ERP <no-reply@saloonerp.com>";

    const mailOptions = {
      from: fromAddress,
      to,
      subject,
      html,
      text,
    };

    if (this.transporter) {
      try {
        const info = await this.transporter.sendMail(mailOptions);
        logger.info(`📧 [EMAIL_SENT] MessageId: ${info.messageId} to ${to}`);
        return info;
      } catch (err) {
        logger.error(
          `❌ [SMTP_SEND_FAILED] Failed to send email to ${to}: ${err.message}`,
        );
        throw err;
      }
    }

    // Fallback in development when SMTP is not configured (redact any reset/verification tokens)
    const redactedText = (text || "").replace(/token=[^&\s]+/gi, "token=[REDACTED]");
    logger.info(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    logger.info(`📧 [DEV_EMAIL_DISPATCH] To: ${to}`);
    logger.info(`Subject: ${subject}`);
    logger.info(`Text Content:\n${redactedText}`);
    logger.info(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    return { devMode: true, to, subject };
  }

  async sendWelcomeCredentialsEmail({ email, name, username, tempPassword }) {
    const subject = "Welcome to Saloon ERP — Account Created";
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f4f6f9; color: #333; margin: 0; padding: 20px; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.1); }
          .header { background: #4f46e5; color: #ffffff; padding: 24px; text-align: center; }
          .header h1 { margin: 0; font-size: 24px; font-weight: 600; }
          .content { padding: 32px 24px; line-height: 1.6; }
          .credentials-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 16px 20px; margin: 20px 0; }
          .cred-row { margin-bottom: 10px; font-size: 15px; }
          .cred-row strong { color: #475569; width: 140px; display: inline-block; }
          .cred-value { font-family: monospace; font-size: 16px; color: #0f172a; background: #e2e8f0; padding: 2px 8px; border-radius: 4px; }
          .notice { background: #fffbeb; border-left: 4px solid #f59e0b; padding: 12px 16px; margin: 20px 0; font-size: 14px; color: #92400e; }
          .footer { background: #f1f5f9; padding: 16px; text-align: center; font-size: 12px; color: #64748b; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>Saloon ERP Portal</h1>
          </div>
          <div class="content">
            <h2>Welcome aboard, ${name}!</h2>
            <p>Your staff account has been provisioned on Saloon ERP. Please use the initial credentials below to complete your first-login setup and activate your permanent password.</p>
            
            <div class="credentials-box">
              <div class="cred-row"><strong>Username:</strong> <span class="cred-value">${username}</span></div>
              <div class="cred-row"><strong>Email:</strong> <span class="cred-value">${email}</span></div>
              <div class="cred-row"><strong>Temp Password:</strong> <span class="cred-value">${tempPassword}</span></div>
            </div>

            <div class="notice">
              <strong>Security Requirement:</strong> Upon first login with this temporary password, you will be prompted to verify a 6-digit OTP and set a permanent password.
            </div>

            <p>If you did not request this account, please contact your Organization Administrator immediately.</p>
          </div>
          <div class="footer">
            &copy; ${new Date().getFullYear()} Saloon ERP. All rights reserved.
          </div>
        </div>
      </body>
      </html>
    `;

    const text = `Welcome ${name}!\n\nYour Saloon ERP account has been created.\n\nUsername: ${username}\nEmail: ${email}\nTemp Password: ${tempPassword}\n\nPlease log in and activate your account with a new permanent password.`;

    return this.sendMail({ to: email, subject, html, text });
  }

  async sendVerificationEmail({ email, name, token }) {
    const subject = "Verify Your Saloon ERP Email Address";
    const verificationUrl = `${process.env.APP_URL || "http://localhost:5000"}/api/v1/auth/verify-email?token=${token}`;

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: 'Segoe UI', sans-serif; background-color: #f4f6f9; color: #333; margin: 0; padding: 20px; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 8px; padding: 32px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); }
          .btn { display: inline-block; background-color: #4f46e5; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 6px; font-weight: 600; margin: 20px 0; }
        </style>
      </head>
      <body>
        <div class="container">
          <h2>Email Verification</h2>
          <p>Hello ${name},</p>
          <p>Thank you for registering with Saloon ERP. Please click the button below to verify your email address:</p>
          <a href="${verificationUrl}" class="btn" style="color: #ffffff;">Verify Email Address</a>
          <p>Or copy and paste this link in your browser:<br><code>${verificationUrl}</code></p>
        </div>
      </body>
      </html>
    `;

    const text = `Hello ${name},\n\nPlease verify your email address by visiting this URL: ${verificationUrl}`;

    return this.sendMail({ to: email, subject, html, text });
  }

  async sendPasswordResetEmail({ email, name, token, organizationId }) {
    const settings = organizationId
      ? await OrganizationSettings.findOne({ organizationId }).lean()
      : null;
    const brandName =
      settings?.profile?.displayName || settings?.businessName || "Saloon ERP";
    const subject = `Reset Your ${brandName} Password`;

    const configuredUrl = process.env.FRONTEND_URL || process.env.APP_URL;
    if (env.NODE_ENV === "production") {
      if (!configuredUrl || !configuredUrl.startsWith("https://")) {
        throw new Error(
          "FRONTEND_URL must be configured as a valid HTTPS URL in production",
        );
      }
    }
    const baseUrl = (configuredUrl || "http://localhost:3000").replace(
      /\/+$/,
      "",
    );
    const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(token)}`;
    const safeName = escapeHtml(name || "there");
    const safeBrand = escapeHtml(brandName);
    const safeResetUrl = escapeHtml(resetUrl);

    const bodyHtml = `
      <h2 style="margin:0 0 16px;font-size:20px;font-weight:700;color:#18181b;">Reset Your Password</h2>
      <p style="margin:0 0 14px;">Hello ${safeName},</p>
      <p style="margin:0 0 14px;">We received a request to reset the password associated with your ${safeBrand} account.</p>
      <p style="margin:0 0 22px;">Click the button below to choose a new password.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
        <tr>
          <td align="center" bgcolor="#18181b" style="border-radius:8px;border-bottom:2px solid #d4af37;">
            <a href="${safeResetUrl}" target="_blank" style="display:inline-block;padding:12px 28px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">Reset Password</a>
          </td>
        </tr>
      </table>
      <div style="margin:0 0 18px;padding:14px 16px;background-color:#fafafa;border:1px solid #e4e4e7;border-radius:8px;font-size:13px;line-height:1.6;color:#3f3f46;">
        <div style="margin-bottom:4px;">&bull; This link expires in <strong>10 minutes</strong>.</div>
        <div style="margin-bottom:4px;">&bull; The link can only be used once.</div>
        <div style="margin-bottom:4px;">&bull; If you did not request this change, you can safely ignore this email.</div>
        <div>&bull; Your password will not change unless you complete the reset process.</div>
      </div>
      <p style="margin:0;font-size:12px;line-height:1.5;color:#71717a;word-break:break-all;">
        If the button does not work, copy and paste this link into your browser:<br />
        <a href="${safeResetUrl}" style="color:#18181b;text-decoration:underline;">${safeResetUrl}</a>
      </p>
    `;

    const html = wrapEmailHtml({
      brandName,
      title: subject,
      bodyHtml,
      contactEmail: settings?.profile?.email,
      contactPhone: settings?.profile?.phone,
    });

    const text = [
      `Hello ${name || "there"},`,
      "",
      `We received a request to reset the password associated with your ${brandName} account.`,
      "",
      `Reset your password using the link below (expires in 10 minutes, single-use):`,
      resetUrl,
      "",
      "If you did not request this change, you can safely ignore this email.",
      "Your password will not change unless you complete the reset process.",
      "",
      `Warm regards,`,
      `The ${brandName} Team`,
    ].join("\n");

    return this.sendMail({ to: email, subject, html, text });
  }
}
