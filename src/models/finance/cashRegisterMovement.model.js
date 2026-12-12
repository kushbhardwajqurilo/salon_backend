import mongoose from "mongoose";

const MAX_PAISE_AMOUNT = 10_000_000_000; // ₹10 Crore (100,000,000.00 INR)

const safePositivePaiseValidator = {
  validator: (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_PAISE_AMOUNT,
  message: `amountPaise must be a safe integer between 1 and ${MAX_PAISE_AMOUNT}`,
};

const cashRegisterMovementSchema = new mongoose.Schema(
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
    dayClosureId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DayClosure",
      required: true,
      index: true,
    },
    businessDate: {
      type: String, // "YYYY-MM-DD" in branch timezone
      required: true,
      trim: true,
    },
    type: {
      type: String,
      enum: ["transfer_to_safe", "bank_deposit", "owner_withdrawal"],
      required: true,
      index: true,
    },
    amountPaise: {
      type: Number,
      required: true,
      validate: safePositivePaiseValidator,
    },
    destination: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    referenceNumber: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    receiptAttachmentUrl: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    receiverConfirmation: {
      confirmed: { type: Boolean, default: false },
      receiverName: { type: String, trim: true, maxlength: 120, default: "" },
      confirmationIdempotencyKey: {
        type: String,
        trim: true,
        maxlength: 200,
        default: null,
      },
      confirmationPayloadHash: {
        type: String,
        trim: true,
        default: null,
      },
      confirmedByName: { type: String, trim: true, maxlength: 120, default: "" },
      confirmedByUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      confirmedAt: { type: Date, default: null },
      confirmationNote: { type: String, trim: true, maxlength: 300, default: "" },
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    movedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    requestPayloadHash: {
      type: String,
      required: true,
      trim: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

// Prevent duplicate movement creation for the same organization + branch + idempotencyKey
cashRegisterMovementSchema.index(
  { organizationId: 1, branchId: 1, idempotencyKey: 1 },
  { unique: true }
);
cashRegisterMovementSchema.index({
  organizationId: 1,
  branchId: 1,
  businessDate: 1,
  movedAt: -1,
});
cashRegisterMovementSchema.index(
  { organizationId: 1, branchId: 1, "receiverConfirmation.confirmationIdempotencyKey": 1 },
  {
    unique: true,
    partialFilterExpression: {
      "receiverConfirmation.confirmationIdempotencyKey": { $type: "string" },
    },
  }
);

// Enforce append-only immutability for cash movements
const immutableMovementError = () =>
  new Error("CashRegisterMovement records are append-only and cannot be modified or deleted");

cashRegisterMovementSchema.pre("save", function () {
  if (!this.isNew) {
    throw immutableMovementError();
  }
});

cashRegisterMovementSchema.pre("deleteOne", { document: true, query: true }, function () {
  throw immutableMovementError();
});

for (const hook of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "findOneAndReplace",
  "deleteMany",
  "findOneAndDelete",
]) {
  cashRegisterMovementSchema.pre(hook, function () {
    throw immutableMovementError();
  });
}

cashRegisterMovementSchema.set("toJSON", {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  },
});

export const CashRegisterMovement =
  mongoose.models.CashRegisterMovement ||
  mongoose.model("CashRegisterMovement", cashRegisterMovementSchema);
