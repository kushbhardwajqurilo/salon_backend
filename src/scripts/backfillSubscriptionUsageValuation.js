import dns from "node:dns";
import mongoose from "mongoose";
import dotenv from "dotenv";

try {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
} catch {
  // Ignore if DNS override is unsupported.
}

dotenv.config();

import { SubscriptionUsage } from "../models/subscriptions/subscriptionUsage.model.js";
import { Invoice } from "../models/billing/invoice.model.js";
import { Appointment } from "../models/appointments/appointment.model.js";
import { buildSubscriptionUsageValuation } from "../utils/subscriptionUsageValuation.js";

const parseArg = (name) => {
  const prefix = `${name}=`;
  const arg = process.argv.find((entry) => entry.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
};

const missingValuationFilter = {
  $and: [
    {
      $or: [
        { valuePaise: null },
        { valuePaise: { $exists: false } },
      ],
    },
    {
      $or: [
        { unitPriceSnapshot: null },
        { unitPriceSnapshot: { $exists: false } },
      ],
    },
  ],
};

const findMatchingInvoiceLine = (invoice, usage) => {
  const lines = Array.isArray(invoice?.lines) ? invoice.lines : [];
  const usageId = String(usage._id);
  const exactLine =
    (usage.invoiceLineId &&
      lines.find(
        (line) => String(line._id) === String(usage.invoiceLineId),
      )) ||
    lines.find(
      (line) =>
        line.subscriptionUsageId &&
        String(line.subscriptionUsageId) === usageId,
    ) ||
    (usage.appointmentServiceId &&
      lines.find(
        (line) =>
          line.appointmentServiceId &&
          String(line.appointmentServiceId) ===
            String(usage.appointmentServiceId),
      ));

  if (exactLine) return exactLine;

  const serviceMatches = lines.filter(
    (line) =>
      usage.serviceId &&
      line.serviceId &&
      String(line.serviceId) === String(usage.serviceId) &&
      line.appliedSubscriptionId &&
      String(line.appliedSubscriptionId) ===
        String(usage.subscriptionId),
  );

  return (
    serviceMatches.find(
      (line) =>
        !line.appointmentServiceId &&
        !line.subscriptionUsageId,
    ) ||
    serviceMatches.find(
      (line) =>
        !line.appointmentServiceId &&
        line.subscriptionUsageId === null,
    ) ||
    null
  );
};

const findMatchingAppointmentLine = (appointment, usage) => {
  const services = Array.isArray(appointment?.services)
    ? appointment.services
    : [];
  return services.find(
    (service) =>
      usage.appointmentServiceId &&
      String(service._id) === String(usage.appointmentServiceId),
  );
};

async function resolveValuation(usage) {
  const invoiceId =
    usage.subscriptionInvoiceId || usage.invoiceId || null;
  if (invoiceId) {
    const invoice = await Invoice.findById(invoiceId).lean();
    const line = findMatchingInvoiceLine(invoice, usage);
    if (line) {
      const value =
        line.subscriptionCoveredAmount ??
        line.lineTotal ??
        null;
      const valuation = buildSubscriptionUsageValuation({
        value,
        quantity: usage.quantity,
        source: "invoice_line_backfill",
        capturedAt: usage.createdAt || new Date(),
      });
      if (valuation) return valuation;
    }
  }

  if (usage.appointmentId) {
    const appointment = await Appointment.findById(
      usage.appointmentId,
    ).lean();
    const line = findMatchingAppointmentLine(appointment, usage);
    if (line) {
      const valuation = buildSubscriptionUsageValuation({
        unitPrice: line.price,
        quantity: usage.quantity,
        source: "appointment_service_backfill",
        capturedAt: usage.createdAt || new Date(),
      });
      if (valuation) return valuation;
    }
  }

  return null;
}

async function backfillSubscriptionUsageValuation() {
  const isDryRun = process.argv.includes("--dry-run");
  const usageId = parseArg("--usage-id");
  const organizationId = parseArg("--organization-id");
  const limitArg = parseArg("--limit");
  const limit = limitArg ? Number(limitArg) : 1000;
  const uri = process.env.MONGO_URI;

  if (!uri) throw new Error("MONGO_URI is missing from environment.");
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error("--limit must be a positive integer.");
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
  const filter = {
    ...missingValuationFilter,
    isDeleted: false,
  };
  if (usageId) filter._id = new mongoose.Types.ObjectId(usageId);
  if (organizationId) {
    filter.organizationId = new mongoose.Types.ObjectId(organizationId);
  }

  const usages = await SubscriptionUsage.find(filter)
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean();

  let updated = 0;
  let unresolved = 0;
  for (const usage of usages) {
    const valuation = await resolveValuation(usage);
    if (!valuation) {
      unresolved += 1;
      console.warn(
        `Unresolved valuation for SubscriptionUsage ${usage._id}`,
      );
      continue;
    }

    if (!isDryRun) {
      await SubscriptionUsage.updateOne(
        {
          _id: usage._id,
          $and: [
            {
              $or: [
                { valuePaise: null },
                { valuePaise: { $exists: false } },
              ],
            },
            {
              $or: [
                { unitPriceSnapshot: null },
                { unitPriceSnapshot: { $exists: false } },
              ],
            },
          ],
        },
        { $set: valuation },
      );
    }
    updated += 1;
  }

  console.log(
    `SubscriptionUsage valuation backfill complete: candidates=${usages.length}, updated=${updated}, unresolved=${unresolved}, dryRun=${isDryRun}`,
  );
  await mongoose.disconnect();
}

backfillSubscriptionUsageValuation().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect();
  process.exitCode = 1;
});
