import mongoose from "mongoose";
import { auditPlugin } from "../../database/plugins/audit.js";
import { sourceAttributionSchema } from "../staff/staffAttribution.schema.js";

const subscriptionUsageSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Organization",
      required: true,
      index: true,
    },
    subscriptionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Subscription",
      required: true,
      index: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    serviceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Service",
      required: true,
    },
    serviceName: {
      type: String,
      required: true,
      trim: true,
    },
    quantity: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },
    valuePaise: {
      type: Number,
      min: 0,
      default: null,
    },
    unitPriceSnapshot: {
      type: Number,
      min: 0,
      default: null,
    },
    valuationSource: {
      type: String,
      enum: [
        "invoice_line",
        "appointment_service",
        "invoice_line_backfill",
        "appointment_service_backfill",
      ],
      default: null,
    },
    valuationCapturedAt: {
      type: Date,
      default: null,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: true,
      index: true,
    },
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    attribution: {
      type: sourceAttributionSchema,
      default: () => ({}),
    },
    verificationMethod: {
      type: String,
      enum: ["otp", "manual", "manual_override"],
      default: "otp",
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: null,
    },
    challengeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SubscriptionConsumptionChallenge",
      default: null,
      index: true,
    },
    invoiceAuthorizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InvoiceSubscriptionAuthorization",
      default: null,
      index: true,
    },
    invoiceLineId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    overrideMeta: {
      type: new mongoose.Schema(
        {
          reasonCode: { type: String, trim: true, default: null },
          reasonText: { type: String, trim: true, default: null },
          actorRole: { type: String, trim: true, default: null },
          permissionUsed: { type: String, trim: true, default: null },
        },
        { _id: false }
      ),
      default: null,
    },
    appointmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Appointment",
      default: null,
    },
    appointmentServiceId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    appointmentCode: {
      type: String,
      trim: true,
      default: null,
    },
    subscriptionInvoiceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Invoice",
      default: null,
      index: true,
    },
    // Production-Grade Reversal Tracking
    isReversed: {
      type: Boolean,
      default: false,
      index: true,
    },
    reversedAt: {
      type: Date,
      default: null,
    },
    reversedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reversalReason: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: null,
    },
    reversalOperationId: {
      type: String,
      trim: true,
      default: null,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

// Compound indexes for fast historical timeline queries
subscriptionUsageSchema.index({ organizationId: 1, subscriptionId: 1, createdAt: -1 });
subscriptionUsageSchema.index({ organizationId: 1, subscriptionId: 1, isReversed: 1 });
subscriptionUsageSchema.index({ organizationId: 1, customerId: 1, createdAt: -1 });
subscriptionUsageSchema.index({ organizationId: 1, branchId: 1, createdAt: -1 });

// Unique index enforcing that a specific appointment service line can only have one active (non-reversed) redemption
subscriptionUsageSchema.index(
  { appointmentId: 1, appointmentServiceId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      appointmentServiceId: { $type: "objectId" },
      isReversed: false,
    },
  }
);

// Unique index enforcing that a specific invoice line can only have one active (non-reversed) redemption
subscriptionUsageSchema.index(
  { subscriptionInvoiceId: 1, invoiceLineId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      subscriptionInvoiceId: { $type: "objectId" },
      invoiceLineId: { $type: "objectId" },
      isReversed: false,
    },
  }
);

subscriptionUsageSchema.plugin(auditPlugin);

export const SubscriptionUsage = mongoose.model(
  "SubscriptionUsage",
  subscriptionUsageSchema
);
