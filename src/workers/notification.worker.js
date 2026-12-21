import { Worker } from "bullmq";
import { logger } from "../utils/logger.js";
import { EmailService } from "../services/notifications/email.service.js";
import { SmsService } from "../services/notifications/sms.service.js";
import { redisOptions } from "../config/redis.js";
import { orchestrateOutboxEvent } from "../services/notifications/notificationOrchestrator.service.js";
import {
  resolveAndRenderNotificationTemplate,
  wrapEmailHtml,
  escapeHtml,
} from "../services/notifications/notificationTemplate.service.js";
import { redactSensitiveText } from "../services/notifications/notificationEventContract.js";
import { Notification } from "../models/notifications/notification.model.js";

const emailService = new EmailService();
const smsService = new SmsService();

let notificationWorker = null;
let emailWorker = null;
let smsWorker = null;

/**
 * Resolves contact info (email or phone) for an orchestrated notification recipient.
 */
async function resolveRecipientContact({ recipientType, recipientId, organizationId }) {
  if (!recipientId) return { email: null, phone: null, name: null };

  if (recipientType === "customer" || recipientType === "payer" || recipientType === "beneficiary") {
    const { Customer } = await import("../models/customers/customer.model.js");
    const cust = await Customer.findOne({ _id: recipientId, organizationId }).lean();
    if (cust) return { email: cust.email || null, phone: cust.phone || null, name: cust.name || null };
  }

  const { User } = await import("../models/users/user.model.js");
  const user = await User.findOne({ _id: recipientId, organizationId }).lean();
  if (user) return { email: user.email || null, phone: user.phone || null, name: user.name || null };

  return { email: null, phone: null, name: null };
}

/**
 * Processes an orchestrated notification job (email or sms) from BullMQ.
 */
export async function processOrchestratedNotificationJob(job, channel) {
  const { notificationId, organizationId, recipientId, metadata } = job.data || {};
  if (!notificationId || !organizationId) {
    logger.warn(`[ORCHESTRATED_JOB_INVALID] Missing notificationId or organizationId for ${job.name}`);
    return false;
  }

  const existing = await Notification.findOne({ notificationId, organizationId }).lean();
  if (!existing) {
    logger.warn(`[ORCHESTRATED_JOB_NOT_FOUND] Notification ${notificationId} not found`);
    return false;
  }

  if (["sent", "delivered", "cancelled"].includes(existing.status)) {
    return true;
  }

  const claimed = await Notification.findOneAndUpdate(
    {
      _id: existing._id,
      status: { $in: ["queued", "pending", "failed"] },
    },
    { $set: { status: "processing" } },
    { returnDocument: 'after' },
  );

  if (!claimed) {
    return true;
  }

  const markFailed = async (reason) => {
    await Notification.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: "failed",
          failureReason: redactSensitiveText(String(reason || "Delivery failed")).slice(0, 500),
        },
      },
    );
  };

  const contact = await resolveRecipientContact({
    recipientType: claimed.recipientType,
    recipientId: recipientId || claimed.recipientId,
    organizationId,
  });

  const targetAddress = channel === "email" ? contact.email : contact.phone;
  if (!targetAddress) {
    await markFailed(`Recipient ${channel} contact missing`);
    logger.warn(`[ORCHESTRATED_JOB_NO_CONTACT] id=${notificationId} channel=${channel}`);
    return false;
  }

  const rawMetadata = metadata || claimed.metadata || {};
  const templateVariables = {
    ...(contact.name ? { name: contact.name } : {}),
    ...rawMetadata,
  };

  const rendered = await resolveAndRenderNotificationTemplate({
    organizationId,
    eventType: job.name,
    channel,
    variables: templateVariables,
  });

  if (rendered.source === "none" || !rendered.body) {
    await markFailed(`No active template found for ${job.name} (${channel})`);
    logger.warn(`[ORCHESTRATED_JOB_NO_TEMPLATE] id=${notificationId} event=${job.name} channel=${channel}`);
    return false;
  }

  try {
    if (channel === "email") {
      await emailService.sendMail({
        to: targetAddress,
        subject: rendered.subject || "Notification",
        html: rendered.html || rendered.body,
        text: rendered.body,
      });
    } else {
      await smsService.sendSms({
        phone: targetAddress,
        message: rendered.body,
      });
    }

    await Notification.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: "sent",
          sentAt: new Date(),
          failureReason: null,
        },
      },
    );
    return true;
  } catch (err) {
    await markFailed(err?.message || "Provider delivery failed");
    throw err;
  }
}

/**
 * Core outbox-to-notification orchestrator job processor.
 */
export const processNotificationJob = async (job) => {
  logger.info(`📥 Processing Notification Outbox Job [${job.id}] - ${job.name}`);
  return await orchestrateOutboxEvent(job.data);
};

/**
 * Core SMS job processor exported for direct testability and worker execution
 */
export const processSmsJob = async (job) => {
  logger.info(`📥 Processing SMS Job [${job.id}] - ${job.name}`);
  switch (job.name) {
    case "sendOtpSMS": {
      const { phone, otp, templateId, challengeId, dispatchSeq } = job.data;
      if (!phone || !otp) return false;

      // If this job is associated with a SubscriptionConsumptionChallenge, guard against stale OTP delivery:
      // 1. Challenge must exist, be pending in both status and redemptionState, and be unexpired
      // 2. Its current dispatchSeq must match this job's dispatchSeq exactly
      // 3. The SHA-256 hash of this job's OTP must match the challenge's persisted otpHash
      if (challengeId) {
        const { SubscriptionConsumptionChallenge } = await import(
          "../models/subscriptions/subscriptionConsumptionChallenge.model.js"
        );
        const crypto = await import("crypto");
        const candidateHash = crypto
          .createHash("sha256")
          .update(otp.toString().trim())
          .digest("hex");

        const now = new Date();
        const activeChallenge = await SubscriptionConsumptionChallenge.findOne({
          _id: challengeId,
          status: "pending",
          redemptionState: "pending",
          expiresAt: { $gt: now },
        });

        if (!activeChallenge) {
          logger.warn(
            `[OTP_SMS_SKIPPED] Job [${job.id}] skipped: Challenge ${challengeId} is no longer pending or has expired`,
          );
          return false;
        }

        if (dispatchSeq !== undefined && activeChallenge.dispatchSeq !== dispatchSeq) {
          logger.warn(
            `[OTP_SMS_STALE_SKIPPED] Job [${job.id}] skipped: Job dispatchSeq (${dispatchSeq}) does not match active challenge dispatchSeq (${activeChallenge.dispatchSeq})`,
          );
          return false;
        }

        if (activeChallenge.otpHash !== candidateHash) {
          logger.warn(
            `[OTP_SMS_STALE_SKIPPED] Job [${job.id}] skipped: OTP hash does not match active challenge otpHash`,
          );
          return false;
        }
      }

      return await smsService.sendOtpSMS({ phone, otp, templateId });
    }
    case "sendAppointmentReminderSMS": {
      const { appointmentId, organizationId } = job.data;
      const { Appointment } =
        await import("../models/appointments/appointment.model.js");
      const { Customer } =
        await import("../models/customers/customer.model.js");
      const { Branch } =
        await import("../models/branches/branch.model.js");
      const { formatUTCToLocal } =
        await import("../services/appointments/appointment.service.js");

      // ATOMIC CLAIM: Only proceed if sms.status is scheduled, pending, or failed (for retries) and appointment is active
      const apt = await Appointment.findOneAndUpdate(
        {
          _id: appointmentId,
          organizationId,
          isDeleted: false,
          status: "scheduled",
          "reminder.enabled": true,
          "reminder.sms.status": {
            $in: ["scheduled", "pending", "failed"],
          },
        },
        {
          $set: { "reminder.sms.status": "processing" },
        },
        { returnDocument: 'after' },
      );

      if (!apt) {
        logger.warn(
          `[REMINDER_SKIPPED] Appointment ${appointmentId} not eligible or already processing/sent/terminal`,
        );
        return true;
      }

      const customer = await Customer.findOne({
        _id: apt.customerId,
        organizationId,
        isDeleted: false,
      });
      if (!customer || !customer.phone) {
        const emailStatus = apt.reminder?.email?.status || "pending";
        const aggStatus =
          emailStatus === "sent" ? "partial_delivery" : "failed";
        await Appointment.updateOne(
          { _id: appointmentId },
          {
            "reminder.sms.status": "failed",
            "reminder.sms.failedAt": new Date(),
            "reminder.sms.failureReason":
              "Customer phone missing or unconfigured",
            "reminder.status": aggStatus,
            "reminder.failureReason":
              "Customer phone missing or unconfigured",
          },
        );
        logger.warn(
          `[REMINDER_FAILED] Customer ${apt.customerId} has no phone number`,
        );
        return false;
      }

      const branch = await Branch.findOne({
        _id: apt.branchId,
        organizationId,
      });
      const tz = branch?.timezone || "Asia/Kolkata";
      const formatted = formatUTCToLocal(apt.startAt, tz);

      let staffName = "";
      if (apt.staffId) {
        const { Staff } = await import("../models/staff/staff.model.js");
        const staffDoc = await Staff.findOne({
          _id: apt.staffId,
          organizationId,
          isDeleted: false,
        })
          .select("name")
          .lean();
        staffName = staffDoc?.name || "";
      }

      const serviceNames = Array.isArray(apt.services)
        ? apt.services.map((s) => s.name || s.serviceName).filter(Boolean).join(", ")
        : "";
      const rendered = await resolveAndRenderNotificationTemplate({
        organizationId,
        eventType: "appointment.reminder_due",
        channel: "sms",
        variables: {
          customerName: customer.name || "Customer",
          appointmentCode: apt.appointmentCode || "",
          startAt: `${formatted.dateStr} at ${formatted.timeStr}`,
          branchName: branch?.name || "",
          appointmentServices: serviceNames,
          staffName,
          appointmentDuration: apt.totalDuration ? `${apt.totalDuration} mins` : "",
        },
      });

      const cleanedSmsBody = (rendered.body || "")
        .replace(/\s+at\s*\./g, ".")
        .replace(/\s{2,}/g, " ")
        .trim();
      const smsMessage =
        cleanedSmsBody ||
        `Reminder: Your appointment ${apt.appointmentCode} is scheduled for ${formatted.dateStr} at ${formatted.timeStr}.`;

      try {
        await smsService.sendSms({
          phone: customer.phone,
          message: smsMessage,
        });
      } catch (err) {
        const updatedApt = await Appointment.findById(appointmentId);
        const emailStatus =
          updatedApt.reminder?.email?.status || "pending";
        const aggStatus =
          emailStatus === "sent" ? "partial_delivery" : "failed";
        await Appointment.updateOne(
          { _id: appointmentId },
          {
            "reminder.sms.status": "failed",
            "reminder.sms.failedAt": new Date(),
            "reminder.sms.failureReason": err.message,
            "reminder.status": aggStatus,
            "reminder.failureReason": `SMS dispatch failed: ${err.message}`,
          },
        );
        throw err;
      }

      const updatedApt = await Appointment.findById(appointmentId);
      const emailStatus = updatedApt.reminder?.email?.status || "pending";
      const reqChannel = updatedApt.reminder?.channel || "sms";
      const now = new Date();

      let newAggStatus = "sent";
      if (reqChannel === "both" && emailStatus !== "sent") {
        newAggStatus = "partial_delivery";
      }

      await Appointment.updateOne(
        { _id: appointmentId },
        {
          "reminder.sms.status": "sent",
          "reminder.sms.sentAt": now,
          "reminder.sms.failureReason": null,
          "reminder.status": newAggStatus,
          "reminder.sentAt": now,
        },
      );
      return true;
    }
    case "sendSubscriptionCreatedSMS": {
      const { phone, customerName, subscriptionCode, price } = job.data;
      if (!phone) return false;
      return await smsService.sendSms({
        phone,
        message: `Dear ${customerName || "Customer"}, your subscription ${subscriptionCode} has been activated. Amount: INR ${price}. Thank you for choosing us!`,
      });
    }
    case "sendSubscriptionRedemptionSMS": {
      const { phone, customerName, subscriptionCode, services } =
        job.data;
      if (!phone) return false;
      const serviceSummary = Array.isArray(services)
        ? services.map((s) => `${s.quantity}x service`).join(", ")
        : "services";
      return await smsService.sendSms({
        phone,
        message: `Dear ${customerName || "Customer"}, redemption confirmed for subscription ${subscriptionCode}: ${serviceSummary}.`,
      });
    }
    case "sendServiceCompletionSMS": {
      const { phone, customerName, appointmentCode } = job.data;
      if (!phone) return false;
      return await smsService.sendSms({
        phone,
        message: `Dear ${customerName || "Valued Customer"}, your appointment ${appointmentCode} has been completed. Thank you for visiting us!`,
      });
    }
    case "sendMembershipActivatedSMS": {
      const { phone, customerName, membershipCode, planName, tier } = job.data;
      if (!phone) return false;
      return await smsService.sendSms({
        phone,
        message: `Dear ${customerName || "Member"}, welcome to ${planName || "our salon"} (${tier || "Standard"} tier)! Your membership ${membershipCode} is now active. Enjoy your exclusive privileges!`,
      });
    }
    default:
      if (job.data?.notificationId) {
        return await processOrchestratedNotificationJob(job, "sms");
      }
      logger.warn(`Unknown SMS job type: ${job.name}`);
      return true;
  }
};

export const startNotificationWorkers = () => {
  if (process.env.JEST_WORKER_ID !== undefined) {
    logger.info(
      "⚙️ Skipping BullMQ notification workers start during Jest test suite execution",
    );
    return;
  }

  try {
    // 0. Notification Outbox Orchestrator Worker
    notificationWorker = new Worker(
      "notification",
      processNotificationJob,
      { connection: redisOptions },
    );

    notificationWorker.on("completed", (job) => {
      logger.info(
        `✅ Notification Job [${job.id}] ${job.name} orchestrated successfully`,
      );
    });

    notificationWorker.on("failed", (job, err) => {
      logger.error(
        `❌ Notification Job [${job?.id}] ${job?.name} failed: ${err.message}`,
      );
    });

    notificationWorker.on("error", (err) => {
      logger.warn(
        `⚠️ [REDIS_WORKER_WARN] Notification Worker connection warning: ${err.message}`,
      );
    });

    // 1. Email Worker Processor
    emailWorker = new Worker(
      "email",
      async (job) => {
        logger.info(`📥 Processing Email Job [${job.id}] - ${job.name}`);
        switch (job.name) {
          case "sendWelcomeCredentialsEmail":
            return await emailService.sendWelcomeCredentialsEmail(job.data);
          case "sendVerificationEmail":
            return await emailService.sendVerificationEmail(job.data);
          case "sendPasswordResetEmail":
            return await emailService.sendPasswordResetEmail(job.data);
          case "sendAppointmentReminderEmail": {
            const { appointmentId, organizationId } = job.data;
            const { Appointment } =
              await import("../models/appointments/appointment.model.js");
            const { Customer } =
              await import("../models/customers/customer.model.js");
            const { Branch } =
              await import("../models/branches/branch.model.js");
            const { formatUTCToLocal } =
              await import("../services/appointments/appointment.service.js");

            // ATOMIC CLAIM: Only proceed if email.status is scheduled, pending, or failed (for retries) and appointment is active
            const apt = await Appointment.findOneAndUpdate(
              {
                _id: appointmentId,
                organizationId,
                isDeleted: false,
                status: "scheduled",
                "reminder.enabled": true,
                "reminder.email.status": {
                  $in: ["scheduled", "pending", "failed"],
                },
              },
              {
                $set: { "reminder.email.status": "processing" },
              },
              { returnDocument: 'after' },
            );

            if (!apt) {
              logger.warn(
                `[REMINDER_SKIPPED] Appointment ${appointmentId} not eligible or already processing/sent/terminal`,
              );
              return true;
            }

            const customer = await Customer.findOne({
              _id: apt.customerId,
              organizationId,
              isDeleted: false,
            });
            if (!customer || !customer.email) {
              const smsStatus = apt.reminder?.sms?.status || "pending";
              const aggStatus =
                smsStatus === "sent" ? "partial_delivery" : "failed";
              await Appointment.updateOne(
                { _id: appointmentId },
                {
                  "reminder.email.status": "failed",
                  "reminder.email.failedAt": new Date(),
                  "reminder.email.failureReason":
                    "Customer email missing or unconfigured",
                  "reminder.status": aggStatus,
                  "reminder.failureReason":
                    "Customer email missing or unconfigured",
                },
              );
              logger.warn(
                `[REMINDER_FAILED] Customer ${apt.customerId} has no email address`,
              );
              return false;
            }

            const branch = await Branch.findOne({
              _id: apt.branchId,
              organizationId,
            });
            const tz = branch?.timezone || "Asia/Kolkata";
            const formatted = formatUTCToLocal(apt.startAt, tz);

            let staffName = "";
            if (apt.staffId) {
              const { Staff } = await import("../models/staff/staff.model.js");
              const staffDoc = await Staff.findOne({
                _id: apt.staffId,
                organizationId,
                isDeleted: false,
              })
                .select("name")
                .lean();
              staffName = staffDoc?.name || "";
            }

            const serviceNames = Array.isArray(apt.services)
              ? apt.services.map((s) => s.name || s.serviceName).filter(Boolean).join(", ")
              : "";
            const rendered = await resolveAndRenderNotificationTemplate({
              organizationId,
              eventType: "appointment.reminder_due",
              channel: "email",
              variables: {
                customerName: customer.name || "Customer",
                appointmentCode: apt.appointmentCode || "",
                startAt: `${formatted.dateStr} at ${formatted.timeStr}`,
                branchName: branch?.name || "",
                appointmentServices: serviceNames,
                staffName,
                appointmentDuration: apt.totalDuration ? `${apt.totalDuration} mins` : "",
              },
            });

            const finalHtml =
              rendered.html ||
              rendered.body ||
              wrapEmailHtml({
                brandName: branch?.name || "Saloon ERP",
                title: `Appointment Reminder — ${apt.appointmentCode || ""}`,
                bodyHtml: `<h2 style="margin:0 0 12px;font-size:20px;font-weight:700;color:#18181b;">Your Appointment Reminder</h2>
<p style="margin:0 0 14px;">Hello ${escapeHtml(customer.name || "Customer")},</p>
<p style="margin:0 0 18px;">This is a friendly reminder for your upcoming appointment.</p>
<div style="margin:0 0 20px;padding:16px 18px;background-color:#fafafa;border:1px solid #e4e4e7;border-radius:10px;font-size:14px;line-height:1.7;color:#27272a;">
  <div><strong>Appointment Code:</strong> ${escapeHtml(apt.appointmentCode || "")}</div>
  <div><strong>Date &amp; Time:</strong> ${escapeHtml(formatted.dateStr)} at ${escapeHtml(formatted.timeStr)}</div>
  ${branch?.name ? `<div><strong>Branch:</strong> ${escapeHtml(branch.name)}</div>` : ""}
  ${serviceNames ? `<div><strong>Services:</strong> ${escapeHtml(serviceNames)}</div>` : ""}
  ${staffName ? `<div><strong>Stylist:</strong> ${escapeHtml(staffName)}</div>` : ""}
  ${apt.totalDuration ? `<div><strong>Duration:</strong> ${escapeHtml(apt.totalDuration)} mins</div>` : ""}
</div>`,
              });

            try {
              await emailService.sendMail({
                to: customer.email,
                subject:
                  rendered.subject ||
                  `Appointment Reminder — ${apt.appointmentCode}`,
                text: `Hello ${customer.name}, this is a reminder for your upcoming appointment ${apt.appointmentCode} on ${formatted.dateStr} at ${formatted.timeStr}${branch?.name ? ` at ${branch.name}` : ""}.`,
                html: finalHtml,
              });
            } catch (err) {
              const updatedApt = await Appointment.findById(appointmentId);
              const smsStatus = updatedApt.reminder?.sms?.status || "pending";
              const aggStatus =
                smsStatus === "sent" ? "partial_delivery" : "failed";
              await Appointment.updateOne(
                { _id: appointmentId },
                {
                  "reminder.email.status": "failed",
                  "reminder.email.failedAt": new Date(),
                  "reminder.email.failureReason": err.message,
                  "reminder.status": aggStatus,
                  "reminder.failureReason": `Email dispatch failed: ${err.message}`,
                },
              );
              throw err;
            }

            const updatedApt = await Appointment.findById(appointmentId);
            const smsStatus = updatedApt.reminder?.sms?.status || "pending";
            const reqChannel = updatedApt.reminder?.channel || "email";
            const now = new Date();

            let newAggStatus = "sent";
            if (reqChannel === "both" && smsStatus !== "sent") {
              newAggStatus = "partial_delivery";
            }

            await Appointment.updateOne(
              { _id: appointmentId },
              {
                "reminder.email.status": "sent",
                "reminder.email.sentAt": now,
                "reminder.email.failureReason": null,
                "reminder.status": newAggStatus,
                "reminder.sentAt": now,
              },
            );
            return true;
          }
          default:
            if (job.data?.notificationId) {
              return await processOrchestratedNotificationJob(job, "email");
            }
            logger.warn(`Unknown email job type: ${job.name}`);
            return true;
        }
      },
      { connection: redisOptions },
    );

    emailWorker.on("completed", (job) => {
      logger.info(
        `✅ Email Job [${job.id}] ${job.name} completed successfully`,
      );
    });

    emailWorker.on("failed", (job, err) => {
      logger.error(
        `❌ Email Job [${job?.id}] ${job?.name} failed: ${err.message}`,
      );
    });

    emailWorker.on("error", (err) => {
      logger.warn(
        `⚠️ [REDIS_WORKER_WARN] Email Worker connection warning: ${err.message}`,
      );
    });

    // 2. SMS Worker Processor
    smsWorker = new Worker(
      "sms",
      processSmsJob,
      { connection: redisOptions },
    );

    smsWorker.on("completed", (job) => {
      logger.info(`✅ SMS Job [${job.id}] ${job.name} completed successfully`);
    });

    smsWorker.on("failed", (job, err) => {
      logger.error(
        `❌ SMS Job [${job?.id}] ${job?.name} failed: ${err.message}`,
      );
    });

    smsWorker.on("error", (err) => {
      logger.warn(
        `⚠️ [REDIS_WORKER_WARN] SMS Worker connection warning: ${err.message}`,
      );
    });

    logger.info(
      "🚀 Active BullMQ Notification Workers (Email & SMS) initialized",
    );
  } catch (error) {
    logger.error(`❌ Failed to start notification workers: ${error.message}`);
  }
};

export const stopNotificationWorkers = async () => {
  if (notificationWorker) await notificationWorker.close();
  if (emailWorker) await emailWorker.close();
  if (smsWorker) await smsWorker.close();
  logger.info("🛑 BullMQ Notification Workers shut down gracefully");
};
