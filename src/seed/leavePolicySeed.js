import mongoose from "mongoose";
import { connectDB } from "../database/db.js";
import { Organization } from "../models/organizations/organization.model.js";
import { LeavePolicy } from "../models/leavePolicies/leavePolicy.model.js";

/**
 * Starter leave policy templates for salon organizations.
 * Treated as mutable starting points: salons can edit rules or deactivate any policy
 * without affecting historical approved leaves (which store policySnapshot).
 */
export const DEFAULT_LEAVE_POLICIES = Object.freeze([
  {
    code: "CL",
    name: "Casual Leave",
    description: "Short-notice personal or casual time off.",
    isPaid: true,
    annualEntitlement: 12,
    carryForwardLimit: 0,
    allowHalfDay: true,
    maxConsecutiveDays: null,
    excludeHolidays: true,
    excludeWeeklyOffs: true,
    excessBehavior: "convert_to_unpaid",
    allowNegativeBalance: false,
    negativeBalancePayrollTreatment: "unpaid_deduction",
  },
  {
    code: "SL",
    name: "Sick Leave",
    description: "Medical or health-related time off.",
    isPaid: true,
    annualEntitlement: 6,
    carryForwardLimit: 0,
    allowHalfDay: true,
    maxConsecutiveDays: null,
    excludeHolidays: true,
    excludeWeeklyOffs: true,
    excessBehavior: "convert_to_unpaid",
    allowNegativeBalance: false,
    negativeBalancePayrollTreatment: "unpaid_deduction",
  },
  {
    code: "LWP",
    name: "Leave Without Pay",
    description: "Unlimited unpaid leave (no balance deducted).",
    isPaid: false,
    annualEntitlement: 0,
    carryForwardLimit: 0,
    allowHalfDay: true,
    maxConsecutiveDays: null,
    excludeHolidays: true,
    excludeWeeklyOffs: true,
    excessBehavior: "reject",
    allowNegativeBalance: false,
    negativeBalancePayrollTreatment: "unpaid_deduction",
  },
]);

/**
 * Idempotently seeds org-wide default leave policies (CL, SL, LWP) for an organization.
 */
export async function seedDefaultLeavePolicies(
  organizationId,
  { actorId = null, session = null } = {}
) {
  if (!organizationId) {
    throw new Error("organizationId is required to seed default leave policies");
  }

  const codes = DEFAULT_LEAVE_POLICIES.map((p) => p.code);
  const existingQuery = LeavePolicy.find({
    organizationId,
    branchId: null,
    code: { $in: codes },
  }).select("code");

  if (session) {
    existingQuery.session(session);
  }

  const existingDocs = await existingQuery.lean();
  const existingCodes = new Set(existingDocs.map((d) => d.code.toUpperCase()));

  const toCreate = DEFAULT_LEAVE_POLICIES.filter((p) => !existingCodes.has(p.code)).map((p) => ({
    ...p,
    organizationId,
    branchId: null,
    isActive: true,
    effectiveFrom: new Date(),
    effectiveTo: null,
    createdBy: actorId || null,
    updatedBy: actorId || null,
  }));

  if (toCreate.length > 0) {
    try {
      await LeavePolicy.insertMany(toCreate, { session: session || undefined, ordered: true });
    } catch (error) {
      if (error?.code !== 11000) {
        throw error;
      }
    }
  }

  return {
    created: toCreate.map((p) => p.code),
    skipped: codes.filter((code) => existingCodes.has(code)),
  };
}

/**
 * One-time, idempotent seed script that adds default salon leave policies
 * (CL, SL, LWP) to all existing organizations.
 *
 * Usage:
 *   node src/seed/leavePolicySeed.js
 */
async function runLeavePolicySeed() {
  try {
    await connectDB();

    const organizations = await Organization.find({}).select("_id name").lean();
    if (!organizations.length) {
      console.log("No organizations found. Nothing to seed.");
      return;
    }

    for (const org of organizations) {
      const result = await seedDefaultLeavePolicies(org._id);
      console.log(
        `Org "${org.name || org._id}": created=[${result.created.join(", ")}] skipped=[${result.skipped.join(", ")}]`
      );
    }

    console.log("Default leave policy seed completed successfully.");
  } catch (error) {
    console.error("Error seeding default leave policies:", error);
    process.exitCode = 1;
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

runLeavePolicySeed();
