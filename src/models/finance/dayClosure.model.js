import mongoose from "mongoose";

const MAX_PAISE_AMOUNT = 10_000_000_000; // ₹10 Crore (100,000,000.00 INR)

const nonNegativePaiseValidator = {
  validator: (v) =>
    v === undefined ||
    v === null ||
    (Number.isSafeInteger(v) && v >= 0 && v <= MAX_PAISE_AMOUNT),
  message: `Amount must be a safe non-negative integer in paise (max ${MAX_PAISE_AMOUNT})`,
};

const signedPaiseValidator = {
  validator: (v) =>
    v === undefined ||
    v === null ||
    (Number.isSafeInteger(v) && Math.abs(v) <= MAX_PAISE_AMOUNT),
  message: `Delta must be a safe integer in paise within +/-${MAX_PAISE_AMOUNT}`,
};

const dayClosureRevisionSchema = new mongoose.Schema(
  {
    revisionNumber: { type: Number, required: true },
    revisionType: {
      type: String,
      enum: ["submitted_correction", "approved_reopen"],
      required: true,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    actionAt: { type: Date, required: true, default: Date.now },
    reason: { type: String, required: true, trim: true },
    previousSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    resubmittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    resubmittedAt: { type: Date, default: null },
    reapprovedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reapprovedAt: { type: Date, default: null },
  },
  { _id: false }
);

const openingCorrectionSchema = new mongoose.Schema(
  {
    originalExpectedOpeningCashPaise: {
      type: Number,
      required: true,
      validate: nonNegativePaiseValidator,
    },
    originalPhysicalOpeningCashPaise: {
      type: Number,
      required: true,
      validate: nonNegativePaiseValidator,
    },
    originalOpeningDeltaPaise: {
      type: Number,
      required: true,
      validate: signedPaiseValidator,
    },
    correctedExpectedOpeningCashPaise: {
      type: Number,
      required: true,
      validate: nonNegativePaiseValidator,
    },
    correctedPhysicalOpeningCashPaise: {
      type: Number,
      required: true,
      validate: nonNegativePaiseValidator,
    },
    correctedOpeningDeltaPaise: {
      type: Number,
      required: true,
      validate: signedPaiseValidator,
    },
    sourceClosureId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DayClosure",
      required: true,
    },
    reason: { type: String, required: true, trim: true },
    correctedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    correctedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: false }
);

const dayClosureSchema = new mongoose.Schema(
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
    businessDate: {
      type: String, // "YYYY-MM-DD" in branch timezone
      required: true,
      trim: true,
    },
    branchTimezone: {
      type: String,
      required: true,
      trim: true,
      default: "Asia/Kolkata",
    },
    systemTotals: {
      cash: { type: Number, required: true, default: 0 },
      card: { type: Number, required: true, default: 0 },
      upi: { type: Number, required: true, default: 0 },
      other: { type: Number, required: true, default: 0 },
      totalCollected: { type: Number, required: true, default: 0 },
      totalRefunded: { type: Number, required: true, default: 0 },
      netExpected: { type: Number, required: true, default: 0 },
    },
    physicalCounts: {
      cash: { type: Number, required: true, default: 0 },
      card: { type: Number, required: true, default: 0 },
      upi: { type: Number, required: true, default: 0 },
      other: { type: Number, required: true, default: 0 },
      totalCounted: { type: Number, required: true, default: 0 },
    },
    discrepancy: {
      cashDelta: { type: Number, required: true, default: 0 },
      cardDelta: { type: Number, required: true, default: 0 },
      upiDelta: { type: Number, required: true, default: 0 },
      otherDelta: { type: Number, required: true, default: 0 },
      totalDelta: { type: Number, required: true, default: 0 },
      reason: { type: String, trim: true, default: "" },
    },
    reconciliationResult: {
      type: String,
      enum: ["balanced", "discrepant"],
      required: function () {
        return this.status === "submitted" || this.status === "approved";
      },
      index: true,
    },
    status: {
      type: String,
      enum: ["open", "submitted", "correction_required", "approved", "reopened"],
      default: "submitted",
      required: true,
      index: true,
    },
    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: function () {
        return this.status === "submitted" || this.status === "approved";
      },
      default: null,
    },
    submittedAt: {
      type: Date,
      required: function () {
        return this.status === "submitted" || this.status === "approved";
      },
      default: function () {
        return this.status === "submitted" || this.status === "approved"
          ? Date.now()
          : null;
      },
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    managerNotes: {
      type: String,
      trim: true,
      default: "",
    },
    opening: {
      type: new mongoose.Schema(
        {
          isInitialSetup: { type: Boolean, default: false },
          previousClosureId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "DayClosure",
            default: null,
          },
          expectedOpeningCashPaise: {
            type: Number,
            required: true,
            validate: nonNegativePaiseValidator,
          },
          physicalOpeningCashPaise: {
            type: Number,
            required: true,
            validate: nonNegativePaiseValidator,
          },
          openingDeltaPaise: {
            type: Number,
            required: true,
            validate: signedPaiseValidator,
          },
          openingDiscrepancyReason: { type: String, trim: true, default: "" },
          openedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
          },
          openedAt: { type: Date, required: true, default: Date.now },
          unresolvedPreviousWarning: { type: Boolean, default: false },
          managerOverrideReason: { type: String, trim: true, default: "" },
          managerOverrideBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          correctionHistory: {
            type: [openingCorrectionSchema],
            default: [],
          },
          notes: { type: String, trim: true, default: "" },
          idempotencyKey: { type: String, trim: true, default: null },
          requestPayloadHash: { type: String, trim: true, default: null },
        },
        { _id: false }
      ),
      default: undefined,
    },
    cashRegisterSummary: {
      type: new mongoose.Schema(
        {
          openingCashPaise: {
            type: Number,
            required: true,
            validate: nonNegativePaiseValidator,
          },
          cashSalesPaise: {
            type: Number,
            required: true,
            validate: nonNegativePaiseValidator,
          },
          cashRefundsPaise: {
            type: Number,
            required: true,
            validate: nonNegativePaiseValidator,
          },
          cashMovementsOutPaise: {
            type: Number,
            required: true,
            validate: nonNegativePaiseValidator,
          },
          expectedClosingCashPaise: {
            type: Number,
            required: true,
            validate: signedPaiseValidator,
          },
          physicalClosingCashPaise: {
            type: Number,
            required: true,
            validate: nonNegativePaiseValidator,
          },
          closingCashDeltaPaise: {
            type: Number,
            required: true,
            validate: signedPaiseValidator,
          },
          remainingRegisterCashPaise: {
            type: Number,
            required: true,
            validate: nonNegativePaiseValidator,
          },
        },
        { _id: false }
      ),
      default: undefined,
    },
    carryForwardDrift: {
      type: new mongoose.Schema(
        {
          hasUnresolvedDrift: { type: Boolean, default: false },
          sourceClosureId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "DayClosure",
            default: null,
          },
          sourceBusinessDate: { type: String, trim: true, default: "" },
          originalExpectedOpeningPaise: {
            type: Number,
            validate: nonNegativePaiseValidator,
          },
          revisedPreviousRemainingPaise: {
            type: Number,
            validate: nonNegativePaiseValidator,
          },
          driftDeltaPaise: {
            type: Number,
            validate: signedPaiseValidator,
          },
          detectedAt: { type: Date, default: null },
          resolved: { type: Boolean, default: false },
          resolvedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          resolvedAt: { type: Date, default: null },
          resolutionNote: { type: String, trim: true, default: "" },
        },
        { _id: false }
      ),
      default: undefined,
    },
    revisionHistory: {
      type: [dayClosureRevisionSchema],
      default: [],
    },
    closingIdempotencyKey: {
      type: String,
      trim: true,
      default: null,
    },
    closingPayloadHash: {
      type: String,
      trim: true,
      default: null,
    },
  },
  { timestamps: true }
);

// Compound unique index ensuring exactly 1 day closure per branch per business date
dayClosureSchema.index({ organizationId: 1, branchId: 1, businessDate: 1 }, { unique: true });
dayClosureSchema.index({ organizationId: 1, branchId: 1, status: 1 });
// DB-level guarantee that a branch's Main Cash Register can be initialized only once
dayClosureSchema.index(
  { organizationId: 1, branchId: 1, "opening.isInitialSetup": 1 },
  {
    unique: true,
    partialFilterExpression: { "opening.isInitialSetup": true },
    name: "uniq_branch_cash_register_initial_setup",
  }
);

dayClosureSchema.set("toJSON", {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  },
});

export const DayClosure =
  mongoose.models.DayClosure || mongoose.model("DayClosure", dayClosureSchema);
