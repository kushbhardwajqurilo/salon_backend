import mongoose from "mongoose";

const subscriptionConsumptionChallengeSchema = new mongoose.Schema(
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
    scope: {
      type: String,
      enum: ["appointment_completion", "invoice_finalization"],
      default: "appointment_completion",
      index: true,
    },
    appointmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Appointment",
      required: false,
      default: null,
    },
    invoiceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Invoice",
      required: false,
      default: null,
      index: true,
    },
    coverageHash: {
      type: String,
      default: null,
      index: true,
    },
    coverageRevision: {
      type: Number,
      default: 0,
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
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    serviceIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Service",
        required: true,
      },
    ],
    serviceLines: [
      {
        appointmentServiceId: {
          type: mongoose.Schema.Types.ObjectId,
          required: false,
          default: null,
        },
        invoiceLineId: {
          type: mongoose.Schema.Types.ObjectId,
          required: false,
          default: null,
        },
        serviceId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Service",
          required: true,
        },
        quantity: {
          type: Number,
          default: 1,
          min: 1,
        },
        appliedSubscriptionId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Subscription",
          required: false,
          default: null,
        },
        subscriptionPlanId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "SubscriptionPlan",
          required: false,
          default: null,
        },
        customerId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Customer",
          required: true,
        },
      },
    ],
    otpHash: {
      type: String,
      required: true,
    },
    dispatchJobId: {
      type: String,
      default: null,
      index: true,
    },
    dispatchSeq: {
      type: Number,
      default: 1,
      min: 1,
    },
    resendCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    dispatchStatus: {
      type: String,
      enum: ["pending", "queued", "sent", "delivered", "failed"],
      default: "pending",
      index: true,
    },
    deliveryError: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    lastDispatchedAt: {
      type: Date,
      default: null,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    resendAvailableAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: false,
      default: null,
    },
    verifiedAt: {
      type: Date,
      default: null,
    },
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    status: {
      type: String,
      enum: ["pending", "in_redemption", "verified", "exhausted", "expired"],
      default: "pending",
      index: true,
    },
    redemptionState: {
      type: String,
      enum: ["pending", "in_redemption", "decremented", "completed", "failed", "restoring", "reconciled"],
      default: "pending",
      index: true,
    },
    redemptionOperationId: {
      type: String,
      default: null,
      index: true,
    },
    reconciliationClaimedAt: {
      type: Date,
      default: null,
      index: true,
    },
    decrements: [
      {
        operationId: { type: String, default: null },
        subscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: "Subscription", required: true },
        memberCustomerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true },
        serviceId: { type: mongoose.Schema.Types.ObjectId, ref: "Service", required: true },
        quantity: { type: Number, required: true },
        appointmentServiceId: { type: mongoose.Schema.Types.ObjectId, default: null },
        decrementedAt: { type: Date, default: null },
        isDecremented: { type: Boolean, default: false },
        isRestored: { type: Boolean, default: false },
        restorationState: {
          type: String,
          enum: ["none", "restoring", "restored"],
          default: "none",
        },
        restoredAt: { type: Date, default: null },
      },
    ],
  },
  {
    timestamps: true,
  }
);

// TTL index for automatic expiry cleanup
subscriptionConsumptionChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// Active challenges lookup compound index
subscriptionConsumptionChallengeSchema.index({
  appointmentId: 1,
  status: 1,
});

// Partial unique index guaranteeing at most ONE active consumption challenge per appointment
subscriptionConsumptionChallengeSchema.index(
  { appointmentId: 1 },
  {
    name: "unique_active_appointment_challenge",
    unique: true,
    partialFilterExpression: {
      $or: [
        { scope: "appointment_completion", status: { $in: ["pending", "in_redemption"] } },
        { scope: "appointment_completion", redemptionState: { $in: ["in_redemption", "decremented", "restoring"] } },
      ],
    },
  }
);

// Partial unique index guaranteeing at most ONE active OTP challenge per invoice
subscriptionConsumptionChallengeSchema.index(
  { invoiceId: 1 },
  {
    name: "unique_active_invoice_challenge",
    unique: true,
    partialFilterExpression: {
      invoiceId: { $type: "objectId" },
      status: { $in: ["pending", "in_redemption"] },
    },
  }
);

export const SubscriptionConsumptionChallenge = mongoose.model(
  "SubscriptionConsumptionChallenge",
  subscriptionConsumptionChallengeSchema
);
