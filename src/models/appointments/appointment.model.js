import mongoose from "mongoose";

const appointmentServiceSnapshotSchema = new mongoose.Schema(
  {
    serviceType: {
      type: String,
      enum: ["registered", "custom"],
      default: "registered",
      required: true,
    },
    serviceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Service",
      required: function () {
        return this.serviceType === "registered";
      },
      default: null,
    },
    name: { type: String, required: true, trim: true },
    duration: { type: Number, required: true, min: 1 }, // positive integer in minutes
    price: { type: Number, required: true, min: 0 },
    appliedSubscriptionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Subscription",
      default: null,
    },
    subscriptionOptOut: { type: Boolean, default: false },
    subscriptionCode: {
      type: String,
      default: null,
      trim: true,
    },
    isRedeemedViaSubscription: { type: Boolean, default: false },
    subscriptionUsageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SubscriptionUsage",
      default: null,
    },
    appliedCustomerMembershipId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CustomerMembership",
      default: null,
    },
    membershipOptOut: { type: Boolean, default: false },
    membershipCode: {
      type: String,
      default: null,
      trim: true,
    },
    membershipDiscountAmount: { type: Number, default: 0, min: 0 },
    membershipDiscountPercentage: { type: Number, default: 0, min: 0 },
    bufferMinutes: { type: Number, default: 0, min: 0, max: 240 },
  },
  { _id: true },
);

const appointmentSchema = new mongoose.Schema(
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
    appointmentCode: { type: String, required: true, trim: true },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    staffId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Staff",
      default: null,
      index: true,
    },
    services: { type: [appointmentServiceSnapshotSchema], required: true },

    // Authoritative Canonical UTC Instants
    startAt: { type: Date, required: true, index: true },
    endAt: { type: Date, required: true, index: true },

    // Snapshot of applied turnaround/cleanup buffer (minutes) and occupied end instant.
    // Never included in billable totalDuration, pricing, or customer reminders.
    bufferMinutes: { type: Number, default: 0, min: 0, max: 240 },
    blockedEndAt: { type: Date, default: null, index: true },
    bufferSource: {
      type: String,
      enum: [
        "branch_override",
        "organization",
        "service_max",
        "system_default",
        "manual_override",
      ],
      default: "system_default",
    },

    // Server-derived Denormalized Presentation Fields (interpreted in Branch Timezone)
    appointmentDate: { type: String, required: true }, // "YYYY-MM-DD"
    startTime: { type: String, required: true }, // "HH:mm"
    endTime: { type: String, required: true }, // "HH:mm"
    totalDuration: { type: Number, required: true }, // Sum of service durations (minutes)

    // Concurrency Serialization Buckets (1-minute ISO resolution)
    slotMinutes: { type: [String], default: [] },

    status: {
      type: String,
      enum: ["scheduled", "in_progress", "completed", "cancelled", "no_show"],
      default: "scheduled",
      required: true,
      index: true,
    },
    startedAt: { type: Date, default: null },
    arrivedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    version: { type: Number, default: 1 },

    bookingType: { type: String, enum: ["advance", "walk_in"], required: true },
    pricing: {
      subtotal: { type: Number, required: true, min: 0 },
      grossSubtotal: { type: Number, default: 0, min: 0 },
      subscriptionWaivedAmount: { type: Number, default: 0, min: 0 },
      membershipDiscountAmount: { type: Number, default: 0, min: 0 },
      manualDiscountAmount: { type: Number, default: 0, min: 0 },
      discount: { type: Number, default: 0, min: 0 },
      total: { type: Number, required: true, min: 0 },
      totalPayable: { type: Number, default: 0, min: 0 },
    },
    notes: { type: String, trim: true, maxlength: 1000, default: "" },
    cancellation: {
      cancelledBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      cancelledAt: { type: Date, default: null },
      reason: { type: String, trim: true, maxlength: 1000, default: null },
    },
    reminder: {
      enabled: { type: Boolean, default: true },
      channel: { type: String, enum: ["email", "sms", "both"], default: "sms" },
      offsetMinutes: { type: Number, default: 60, min: 5 }, // Default 60 mins before start
      sendAt: { type: Date, default: null }, // Calculated UTC Date instant
      status: {
        type: String,
        enum: [
          "pending",
          "scheduled",
          "sent",
          "partial_delivery",
          "failed",
          "cancelled",
        ],
        default: "pending",
      },
      sentAt: { type: Date, default: null },
      failedAt: { type: Date, default: null },
      failureReason: { type: String, default: null },
      email: {
        status: {
          type: String,
          enum: [
            "pending",
            "scheduled",
            "processing",
            "sent",
            "failed",
            "cancelled",
          ],
          default: "pending",
        },
        sentAt: { type: Date, default: null },
        failedAt: { type: Date, default: null },
        failureReason: { type: String, default: null },
      },
      sms: {
        status: {
          type: String,
          enum: [
            "pending",
            "scheduled",
            "processing",
            "sent",
            "failed",
            "cancelled",
          ],
          default: "pending",
        },
        sentAt: { type: Date, default: null },
        failedAt: { type: Date, default: null },
        failureReason: { type: String, default: null },
      },
    },
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null },
    pendingOutboxEvents: [
      {
        eventType: { type: String, required: true },
        idempotencyKey: { type: String, required: true },
        branchId: { type: mongoose.Schema.Types.ObjectId, default: null },
        payload: { type: mongoose.Schema.Types.Mixed, default: {} },
        failedAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);

// Indexes
appointmentSchema.index({ organizationId: 1, branchId: 1, startAt: 1 });
appointmentSchema.index({
  organizationId: 1,
  branchId: 1,
  status: 1,
  appointmentDate: 1,
});
appointmentSchema.index({
  organizationId: 1,
  branchId: 1,
  staffId: 1,
  status: 1,
});
appointmentSchema.index({ organizationId: 1, status: 1, appointmentDate: 1 });
appointmentSchema.index(
  { organizationId: 1, appointmentCode: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } },
);

// Multikey Covered Minute Bucket Concurrency Index
appointmentSchema.index(
  { organizationId: 1, staffId: 1, slotMinutes: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isDeleted: false,
      status: { $in: ["scheduled", "in_progress"] },
      staffId: { $type: "objectId" },
      slotMinutes: { $type: "string" },
    },
  },
);

appointmentSchema.set("toJSON", {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  },
});

export const Appointment = mongoose.model("Appointment", appointmentSchema);
