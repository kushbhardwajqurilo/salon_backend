import mongoose from "mongoose";

const branchSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Organization",
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    address: {
      type: String,
      default: null,
    },
    phone: {
      type: String,
      default: null,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    timezone: {
      type: String,
      default: "Asia/Kolkata",
      trim: true,
    },
    operatingHours: {
      type: Map,
      of: new mongoose.Schema(
        {
          openTime: { type: String, default: null }, // e.g. "09:00"
          closeTime: { type: String, default: null }, // e.g. "20:00"
          isOpen: { type: Boolean, default: true },
        },
        { _id: false },
      ),
      default: null,
    },
    /**
     * @deprecated Use `BranchSettings.appointmentOverrides.bufferMinutes` instead.
     * Retained temporarily for backward API compatibility; ignored by active scheduling.
     */
    bufferMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
  },
);

branchSchema.index({ organizationId: 1, name: 1 }, { unique: true });

export const Branch = mongoose.model("Branch", branchSchema);
