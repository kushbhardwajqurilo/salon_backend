import mongoose from "mongoose";

export const MANUAL_OVERRIDE_REASON_CODES = [
  "customer_no_phone",
  "sms_delivery_failed",
  "sms_delayed",
  "customer_unable_to_verify",
  "otp_attempts_exhausted",
  "operational_exception",
];

const coveredItemSnapshotSchema = new mongoose.Schema(
  {
    invoiceLineId: { type: mongoose.Schema.Types.ObjectId, required: true },
    lineType: { type: String, enum: ["service", "subscription"], default: "service" },
    serviceId: { type: mongoose.Schema.Types.ObjectId, ref: "Service", default: null },
    serviceName: { type: String, trim: true, default: null },
    quantity: { type: Number, default: 1, min: 1 },
    appliedSubscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: "Subscription", default: null },
    subscriptionPlanId: { type: mongoose.Schema.Types.ObjectId, ref: "SubscriptionPlan", default: null },
    appointmentServiceId: { type: mongoose.Schema.Types.ObjectId, default: null },
    subscriptionCoveredAmount: { type: Number, default: 0, min: 0 },
    isSameCartUpsell: { type: Boolean, default: false },
  },
  { _id: false }
);

const invoiceSubscriptionAuthorizationSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Organization",
      required: true,
      index: true,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: true,
      index: true,
    },
    invoiceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Invoice",
      required: true,
      index: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    coverageRevision: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    coverageHash: {
      type: String,
      required: true,
      index: true,
    },
    verificationMethod: {
      type: String,
      enum: ["otp", "manual_override"],
      required: true,
    },
    challengeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SubscriptionConsumptionChallenge",
      default: null,
      index: true,
    },
    authorizedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    authorizedByRole: {
      type: String,
      trim: true,
      default: null,
    },
    authorizedPermission: {
      type: String,
      trim: true,
      required: true,
    },
    manualOverrideReasonCode: {
      type: String,
      enum: [...MANUAL_OVERRIDE_REASON_CODES, null],
      default: null,
    },
    manualOverrideReasonText: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: null,
    },
    subscriptionIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Subscription",
      },
    ],
    subscriptionPlanIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SubscriptionPlan",
      },
    ],
    coveredItems: {
      type: [coveredItemSnapshotSchema],
      default: [],
    },
    status: {
      type: String,
      enum: ["active", "consumed", "invalidated", "reversed"],
      default: "active",
      index: true,
    },
    authorizedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    consumedAt: {
      type: Date,
      default: null,
    },
    invalidatedAt: {
      type: Date,
      default: null,
    },
    invalidationReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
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
  },
  {
    timestamps: true,
  }
);

// Prevent duplicate active or consumed authorizations for the exact same invoice & coverageHash
invoiceSubscriptionAuthorizationSchema.index(
  { invoiceId: 1, coverageHash: 1 },
  {
    name: "unique_active_invoice_coverage_auth",
    unique: true,
    partialFilterExpression: {
      status: { $in: ["active", "consumed"] },
    },
  }
);

invoiceSubscriptionAuthorizationSchema.index({
  organizationId: 1,
  invoiceId: 1,
  status: 1,
  createdAt: -1,
});

export const InvoiceSubscriptionAuthorization =
  mongoose.models.InvoiceSubscriptionAuthorization ||
  mongoose.model("InvoiceSubscriptionAuthorization", invoiceSubscriptionAuthorizationSchema);
