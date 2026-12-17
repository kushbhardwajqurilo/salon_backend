import crypto from "node:crypto";
import mongoose from "mongoose";
import { AppError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import {
  InvoiceSubscriptionAuthorization,
  MANUAL_OVERRIDE_REASON_CODES,
} from "../../models/billing/invoiceSubscriptionAuthorization.model.js";
import { Subscription } from "../../models/subscriptions/subscription.model.js";
import { SubscriptionPlan } from "../../models/subscriptions/subscriptionPlan.model.js";
import { SubscriptionUsage } from "../../models/subscriptions/subscriptionUsage.model.js";
import { SubscriptionConsumptionChallenge } from "../../models/subscriptions/subscriptionConsumptionChallenge.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { AuditLog, AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";
import { SubscriptionRepository } from "../../repositories/subscriptions/subscription.repository.js";
import { hasUserPermission } from "../../middleware/rbac.js";
import { SmsService } from "../notifications/sms.service.js";

export const OTP_EXPIRY_MS = 5 * 60 * 1000;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const MANUAL_OVERRIDE_PERMISSION = "subscriptions.otp_manual_override";

const subscriptionRepo = new SubscriptionRepository();
const smsService = new SmsService();

function createAuthError(message, statusCode, details = {}) {
  const err = new AppError(message, statusCode, details);
  if (details?.errorCode) {
    err.errorCode = details.errorCode;
  }
  err.details = details;
  return err;
}

const toIdString = (val) => {
  if (!val) return null;
  if (typeof val === "string") return val;
  if (val._id) return val._id.toString();
  if (typeof val.toString === "function") return val.toString();
  return null;
};

const toObjectId = (val) => {
  const str = toIdString(val);
  if (!str || !mongoose.Types.ObjectId.isValid(str)) return null;
  return new mongoose.Types.ObjectId(str);
};

export const maskPhone = (phone) => {
  if (!phone || typeof phone !== "string") return null;
  const digits = phone.replace(/\s+/g, "");
  if (digits.length <= 4) return "****";
  return `${digits.slice(0, Math.max(0, digits.length - 4)).replace(/\d/g, "*")}${digits.slice(-4)}`;
};

/**
 * Validates customer, member status, subscription status (active or pending_payment),
 * validity window, branch eligibility, and entitlement balance.
 */
export async function validateSubscriptionEntitlementForInvoice({
  subscription,
  subscriptionId,
  serviceId,
  serviceName,
  customerId,
  branchId,
  organizationId,
  qtyToDeduct = 1,
  accumulatedQty = 0,
  session = null,
}) {
  let sub = subscription;
  if (!sub) {
    let q = Subscription.findOne({
      _id: subscriptionId,
      organizationId,
      isDeleted: false,
    });
    if (session) q = q.session(session);
    sub = await q;
  }

  if (!sub) {
    throw createAuthError(
      `Subscription ${subscriptionId || ""} referenced on service '${serviceName || serviceId}' was not found.`,
      404,
      { errorCode: "SUBSCRIPTION_NOT_FOUND" }
    );
  }

  const eligibleStatuses = ["active", "pending_payment"];
  if (!eligibleStatuses.includes(sub.status)) {
    const statusCode = sub.status === "exhausted" ? 409 : 400;
    throw createAuthError(
      `Applied subscription '${sub.subscriptionCode || sub._id}' is not eligible for consumption (current status: '${sub.status}').`,
      statusCode,
      {
        errorCode:
          sub.status === "exhausted"
            ? "INSUFFICIENT_SUBSCRIPTION_BALANCE"
            : "SUBSCRIPTION_INELIGIBLE_STATUS",
      }
    );
  }

  const rawDoc = sub._doc || sub;
  const hasMembersField = "members" in rawDoc && rawDoc.members !== undefined;
  const isExplicitEmptyMembers =
    hasMembersField && Array.isArray(rawDoc.members) && rawDoc.members.length === 0;
  const hasPopulatedMembers =
    hasMembersField && Array.isArray(rawDoc.members) && rawDoc.members.length > 0;

  let member = null;
  const targetCustStr = toIdString(customerId);

  if (isExplicitEmptyMembers) {
    throw createAuthError(
      "Applied subscription does not belong to this customer.",
      400,
      { errorCode: "SUBSCRIPTION_CUSTOMER_MISMATCH" }
    );
  } else if (hasPopulatedMembers) {
    member = sub.members.find((m) => toIdString(m.customerId) === targetCustStr);
    if (!member) {
      throw createAuthError(
        "Applied subscription does not belong to this customer.",
        400,
        { errorCode: "SUBSCRIPTION_CUSTOMER_MISMATCH" }
      );
    }
    if (!eligibleStatuses.includes(member.status)) {
      throw createAuthError(
        `Customer membership on subscription '${sub.subscriptionCode || sub._id}' is not active (current status: '${member.status}').`,
        400,
        { errorCode: "SUBSCRIPTION_MEMBER_INACTIVE" }
      );
    }
  } else if (toIdString(sub.customerId) !== targetCustStr) {
    throw createAuthError(
      "Applied subscription does not belong to this customer.",
      400,
      { errorCode: "SUBSCRIPTION_CUSTOMER_MISMATCH" }
    );
  }

  const now = new Date();
  if (sub.endDate && new Date(sub.endDate) < now) {
    throw createAuthError(
      `Applied subscription '${sub.subscriptionCode || sub._id}' has expired.`,
      400,
      { errorCode: "SUBSCRIPTION_EXPIRED" }
    );
  }
  if (sub.startDate && new Date(sub.startDate) > now) {
    throw createAuthError(
      `Applied subscription '${sub.subscriptionCode || sub._id}' is not yet active.`,
      400,
      { errorCode: "SUBSCRIPTION_NOT_STARTED" }
    );
  }

  const branchStr = toIdString(branchId);
  const subBranches = Array.isArray(sub.permittedBranchIds) ? sub.permittedBranchIds : [];
  if (subBranches.length > 0 && !subBranches.some((b) => toIdString(b) === branchStr)) {
    throw createAuthError(
      `Applied subscription '${sub.subscriptionCode || sub._id}' is not permitted at this branch.`,
      403,
      { errorCode: "SUBSCRIPTION_BRANCH_NOT_PERMITTED" }
    );
  }

  const memberBranches =
    member && Array.isArray(member.permittedBranchIds) ? member.permittedBranchIds : [];
  if (memberBranches.length > 0 && !memberBranches.some((b) => toIdString(b) === branchStr)) {
    throw createAuthError(
      `Customer membership on subscription '${sub.subscriptionCode || sub._id}' is not permitted at this branch.`,
      403,
      { errorCode: "SUBSCRIPTION_BRANCH_NOT_PERMITTED" }
    );
  }

  const entList = member ? member.entitlements : sub.entitlements;
  const serviceStr = toIdString(serviceId);
  const targetEnt = (entList || []).find((e) => toIdString(e.serviceId) === serviceStr);

  const requiredTotal = (accumulatedQty || 0) + (qtyToDeduct || 1);
  if (!targetEnt || Number(targetEnt.remainingQuantity || 0) < requiredTotal) {
    throw createAuthError(
      `Insufficient subscription entitlement balance for '${serviceName || serviceStr}'. Required: ${requiredTotal}, Available: ${targetEnt?.remainingQuantity ?? 0}.`,
      409,
      { errorCode: "INSUFFICIENT_SUBSCRIPTION_BALANCE" }
    );
  }

  return { sub, member, targetEnt };
}

/**
 * Loads active (non-reversed) SubscriptionUsage docs keyed by appointmentServiceId and invoiceLineId.
 */
async function loadUsageMapsForInvoice(invoice, organizationId, session = null) {
  const appointmentUsageByAptSvcId = new Map();
  const invoiceUsageByLineId = new Map();

  const orClauses = [{ subscriptionInvoiceId: invoice._id }];
  if (invoice.appointmentId) {
    orClauses.push({ appointmentId: invoice.appointmentId });
  }

  let q = SubscriptionUsage.find({
    organizationId,
    $or: orClauses,
    isReversed: { $ne: true },
    isDeleted: false,
  });
  if (session) q = q.session(session);
  const usages = await q.exec();

  for (const usage of usages) {
    const invLineKey = toIdString(usage.invoiceLineId);
    const subInvId = toIdString(usage.subscriptionInvoiceId);
    if (invLineKey && subInvId === toIdString(invoice._id)) {
      invoiceUsageByLineId.set(invLineKey, usage);
    }

    const aptSvcKey = toIdString(usage.appointmentServiceId);
    if (aptSvcKey && (!subInvId || subInvId !== toIdString(invoice._id))) {
      // Usage already completed via appointment-completion OTP (or prior invoice)
      appointmentUsageByAptSvcId.set(aptSvcKey, usage);
    } else if (aptSvcKey && subInvId === toIdString(invoice._id) && !usage.invoiceLineId) {
      // Pre-linked usage reconciled onto appointment
      appointmentUsageByAptSvcId.set(aptSvcKey, usage);
    }
  }

  return { appointmentUsageByAptSvcId, invoiceUsageByLineId };
}

/**
 * Computes the server-authoritative coverage snapshot and SHA-256 fingerprint for an invoice.
 */
export async function computeInvoiceCoverageSnapshot(invoice, organizationId, session = null) {
  const { appointmentUsageByAptSvcId, invoiceUsageByLineId } = await loadUsageMapsForInvoice(
    invoice,
    organizationId,
    session
  );

  const lines = Array.isArray(invoice.lines) ? invoice.lines : [];
  const subPlanLines = lines.filter(
    (l) => l.lineType === "subscription" && (l.subscriptionPlanId || l.subscriptionId)
  );

  const preVerifiedLines = [];
  const unverifiedCoveredLines = [];

  for (const line of lines) {
    if (line.lineType !== "service" || !line.isCoveredBySubscription) {
      continue;
    }

    const aptSvcKey = toIdString(line.appointmentServiceId);
    const invLineKey = toIdString(line._id);
    const lineUsageId = toIdString(line.subscriptionUsageId);

    // Pre-verified if backed by an appointment-completion OTP usage (or prior non-invoice usage)
    const preExistingAptUsage = aptSvcKey ? appointmentUsageByAptSvcId.get(aptSvcKey) : null;
    if (preExistingAptUsage) {
      preVerifiedLines.push({ line, usage: preExistingAptUsage });
      continue;
    }

    // Already consumed on this invoice (e.g. partial payment retry after finalize)
    const invoiceUsage = invLineKey ? invoiceUsageByLineId.get(invLineKey) : null;
    if (invoiceUsage && lineUsageId && toIdString(invoiceUsage._id) === lineUsageId) {
      preVerifiedLines.push({ line, usage: invoiceUsage });
      continue;
    }

    unverifiedCoveredLines.push(line);
  }

  const canonicalCoveredServices = unverifiedCoveredLines
    .map((l) => ({
      lineId: toIdString(l._id),
      serviceId: toIdString(l.serviceId),
      quantity: Number(l.quantity || 1),
      appointmentServiceId: toIdString(l.appointmentServiceId),
      appliedSubscriptionId: toIdString(l.appliedSubscriptionId),
      subscriptionCoveredAmount: Number(Number(l.subscriptionCoveredAmount || 0).toFixed(2)),
      isSameCartUpsell: !l.appliedSubscriptionId,
    }))
    .sort((a, b) => {
      const kA = `${a.lineId || ""}:${a.serviceId || ""}`;
      const kB = `${b.lineId || ""}:${b.serviceId || ""}`;
      return kA.localeCompare(kB);
    });

  const canonicalPlanLines = subPlanLines
    .map((l) => ({
      lineId: toIdString(l._id),
      subscriptionPlanId: toIdString(l.subscriptionPlanId),
      subscriptionId: toIdString(l.subscriptionId),
      unitPrice: Number(Number(l.unitPrice || 0).toFixed(2)),
    }))
    .sort((a, b) => {
      const kA = `${a.lineId || ""}:${a.subscriptionPlanId || a.subscriptionId || ""}`;
      const kB = `${b.lineId || ""}:${b.subscriptionPlanId || b.subscriptionId || ""}`;
      return kA.localeCompare(kB);
    });

  const fingerprintPayload = {
    organizationId: toIdString(invoice.organizationId),
    branchId: toIdString(invoice.branchId),
    invoiceId: toIdString(invoice._id),
    coverageRevision: Number(invoice.coverageRevision || 0),
    customerId: toIdString(invoice.customerId),
    coveredServices: canonicalCoveredServices,
    planLines: canonicalPlanLines,
  };

  const coverageHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(fingerprintPayload))
    .digest("hex");

  return {
    requiresVerification: unverifiedCoveredLines.length > 0,
    unverifiedCoveredLines,
    preVerifiedLines,
    subPlanLines,
    canonicalCoveredServices,
    canonicalPlanLines,
    coverageHash,
    coverageRevision: Number(invoice.coverageRevision || 0),
  };
}

/**
 * Computes a structural signature of subscription-related lines (without coverageRevision)
 * to detect whether draft edits changed covered services, quantities, allocations, or plans.
 */
export function buildDraftCoverageStructureKey(invoice) {
  const lines = Array.isArray(invoice?.lines) ? invoice.lines : [];
  const covered = lines
    .filter((l) => l.lineType === "service" && l.isCoveredBySubscription)
    .map((l) => ({
      lineId: toIdString(l._id),
      serviceId: toIdString(l.serviceId),
      quantity: Number(l.quantity || 1),
      appliedSubscriptionId: toIdString(l.appliedSubscriptionId),
      appointmentServiceId: toIdString(l.appointmentServiceId),
      subscriptionCoveredAmount: Number(Number(l.subscriptionCoveredAmount || 0).toFixed(2)),
    }))
    .sort((a, b) => `${a.serviceId}:${a.lineId}`.localeCompare(`${b.serviceId}:${b.lineId}`));

  const plans = lines
    .filter((l) => l.lineType === "subscription")
    .map((l) => ({
      subscriptionPlanId: toIdString(l.subscriptionPlanId),
      subscriptionId: toIdString(l.subscriptionId),
      unitPrice: Number(Number(l.unitPrice || 0).toFixed(2)),
    }))
    .sort((a, b) =>
      `${a.subscriptionPlanId || a.subscriptionId || ""}`.localeCompare(
        `${b.subscriptionPlanId || b.subscriptionId || ""}`
      )
    );

  return JSON.stringify({
    customerId: toIdString(invoice?.customerId),
    branchId: toIdString(invoice?.branchId),
    covered,
    plans,
  });
}

/**
 * Invalidates active invoice authorizations & pending OTP challenges when invoice coverage changes.
 */
export async function invalidateInvoiceAuthorizations({
  invoice,
  organizationId,
  reason = "Invoice subscription coverage modified",
  actorId = null,
  session = null,
}) {
  if (!invoice?._id) return;

  const now = new Date();
  let authUpdate = InvoiceSubscriptionAuthorization.updateMany(
    {
      invoiceId: invoice._id,
      organizationId,
      status: "active",
    },
    {
      $set: {
        status: "invalidated",
        invalidatedAt: now,
        invalidationReason: reason,
      },
    }
  );
  if (session) authUpdate = authUpdate.session(session);
  const authRes = await authUpdate;

  let chalUpdate = SubscriptionConsumptionChallenge.updateMany(
    {
      invoiceId: invoice._id,
      organizationId,
      scope: "invoice_finalization",
      status: { $in: ["pending", "in_redemption"] },
    },
    {
      $set: {
        status: "expired",
      },
    }
  );
  if (session) chalUpdate = chalUpdate.session(session);
  await chalUpdate;

  invoice.subscriptionAuthorizationId = null;

  if (authRes?.modifiedCount > 0 && actorId) {
    const log = new AuditLog({
      organizationId,
      branchId: invoice.branchId,
      actorId,
      action: AUDIT_ACTIONS.SUBSCRIPTION_INVOICE_AUTH_INVALIDATED,
      entityType: "Invoice",
      entityId: invoice._id,
      description: `Invalidated prior subscription authorization for invoice ${invoice.invoiceNumber || invoice._id}: ${reason}`,
      metadata: {
        invoiceId: invoice._id,
        coverageRevision: invoice.coverageRevision,
        reason,
      },
    });
    await log.save(session ? { session } : undefined).catch(() => {});
  }
}

/**
 * Validates every unverified covered line and plan line on the invoice against subscription rules.
 */
export async function validateInvoiceCoveredLinesEligibility({
  invoice,
  coverageSnapshot,
  organizationId,
  branchId,
  session = null,
}) {
  const { unverifiedCoveredLines, subPlanLines } = coverageSnapshot;
  const accumulatedBySubService = new Map();
  const validatedSubMap = new Map();

  // Check pre-existing subscriptions referenced by service lines
  for (const line of unverifiedCoveredLines) {
    if (!line.appliedSubscriptionId) continue;

    const subKey = toIdString(line.appliedSubscriptionId);
    const svcKey = toIdString(line.serviceId);
    const accKey = `${subKey}:${svcKey}`;
    const accumulatedQty = accumulatedBySubService.get(accKey) || 0;
    const qtyToDeduct = Number(line.quantity || 1);

    const cachedSub = validatedSubMap.get(subKey) || null;
    const { sub } = await validateSubscriptionEntitlementForInvoice({
      subscription: cachedSub,
      subscriptionId: line.appliedSubscriptionId,
      serviceId: line.serviceId,
      serviceName: line.name,
      customerId: invoice.customerId,
      branchId,
      organizationId,
      qtyToDeduct,
      accumulatedQty,
      session,
    });

    validatedSubMap.set(subKey, sub);
    accumulatedBySubService.set(accKey, accumulatedQty + qtyToDeduct);
  }

  // Validate same-cart subscription plan lines for any waived lines without appliedSubscriptionId
  const sameCartWaivedLines = unverifiedCoveredLines.filter((l) => !l.appliedSubscriptionId);
  if (sameCartWaivedLines.length > 0) {
    const planLinesWithPlanId = subPlanLines.filter((pl) => Boolean(pl.subscriptionPlanId));
    if (planLinesWithPlanId.length === 0) {
      throw createAuthError(
        "Invoice contains covered service lines with neither an applied subscription nor a valid same-cart subscription plan.",
        400,
        { errorCode: "MISSING_SUBSCRIPTION_SOURCE" }
      );
    }

    const planEntitlementCapacity = new Map();
    for (const pl of planLinesWithPlanId) {
      let pq = SubscriptionPlan.findOne({
        _id: pl.subscriptionPlanId,
        organizationId,
        isDeleted: false,
      });
      if (session) pq = pq.session(session);
      const plan = await pq;
      if (!plan || !plan.isActive) {
        throw createAuthError(
          `Subscription plan referenced on invoice is inactive or no longer exists.`,
          400,
          { errorCode: "SUBSCRIPTION_PLAN_INACTIVE" }
        );
      }
      if (
        Array.isArray(plan.permittedBranchIds) &&
        plan.permittedBranchIds.length > 0 &&
        !plan.permittedBranchIds.some((b) => toIdString(b) === toIdString(branchId))
      ) {
        throw createAuthError(
          `Subscription plan '${plan.name}' is not permitted at this branch.`,
          403,
          { errorCode: "SUBSCRIPTION_PLAN_BRANCH_NOT_PERMITTED" }
        );
      }

      for (const ent of plan.entitlements || []) {
        const sKey = toIdString(ent.serviceId);
        planEntitlementCapacity.set(
          sKey,
          (planEntitlementCapacity.get(sKey) || 0) + Number(ent.quantity || 0)
        );
      }
    }

    const neededByService = new Map();
    for (const wl of sameCartWaivedLines) {
      const sKey = toIdString(wl.serviceId);
      neededByService.set(sKey, (neededByService.get(sKey) || 0) + Number(wl.quantity || 1));
    }
    for (const [sKey, neededQty] of neededByService.entries()) {
      const availablePlanQty = planEntitlementCapacity.get(sKey) || 0;
      if (availablePlanQty < neededQty) {
        throw createAuthError(
          `Same-cart subscription plan entitlements do not cover requested service quantity (required ${neededQty}, plan allowance ${availablePlanQty}).`,
          409,
          { errorCode: "INSUFFICIENT_PLAN_ENTITLEMENT" }
        );
      }
    }
  }
}

/**
 * Initiates or resends an OTP challenge for an invoice containing unverified subscription coverage.
 * SMS dispatch runs strictly outside DB transactions.
 */
export async function requestInvoiceSubscriptionOtp({
  invoiceId,
  organizationId,
  branchId,
  userId,
  smsSender = null,
}) {
  const invoice = await Invoice.findOne({
    _id: invoiceId,
    organizationId,
    isDeleted: false,
  });

  if (!invoice) {
    throw createAuthError("Invoice not found", 404, { errorCode: "INVOICE_NOT_FOUND" });
  }
  if (toIdString(invoice.branchId) !== toIdString(branchId)) {
    throw createAuthError("Target branchId does not match invoice branch", 400);
  }
  if (invoice.status !== "draft") {
    throw createAuthError(
      `OTP verification is only available for draft invoices (current status: '${invoice.status}').`,
      400,
      { errorCode: "INVALID_INVOICE_STATUS" }
    );
  }

  const coverageSnapshot = await computeInvoiceCoverageSnapshot(invoice, organizationId);
  if (!coverageSnapshot.requiresVerification) {
    throw createAuthError(
      "Invoice has no unverified subscription-covered services requiring OTP.",
      400,
      { errorCode: "NO_UNVERIFIED_SUBSCRIPTION_LINES" }
    );
  }

  // Revalidate subscription & plan eligibility before creating challenge
  await validateInvoiceCoveredLinesEligibility({
    invoice,
    coverageSnapshot,
    organizationId,
    branchId,
  });

  // Return immediately if an active durable authorization already covers this exact snapshot
  const existingAuth = await InvoiceSubscriptionAuthorization.findOne({
    invoiceId: invoice._id,
    organizationId,
    coverageHash: coverageSnapshot.coverageHash,
    status: "active",
  });
  if (existingAuth) {
    return {
      alreadyAuthorized: true,
      authorization: {
        id: existingAuth._id.toString(),
        verificationMethod: existingAuth.verificationMethod,
        coverageHash: existingAuth.coverageHash,
        authorizedAt: existingAuth.authorizedAt,
      },
    };
  }

  const customer = await Customer.findOne({
    _id: invoice.customerId,
    organizationId,
    isDeleted: false,
  });
  if (!customer || customer.status !== "active") {
    throw createAuthError("Customer record is inactive or not found.", 400, {
      errorCode: "CUSTOMER_INACTIVE",
    });
  }
  if (!customer.phone || !String(customer.phone).trim()) {
    throw createAuthError(
      "Customer does not have a registered phone number for OTP delivery.",
      400,
      { errorCode: "CUSTOMER_PHONE_MISSING" }
    );
  }

  const now = new Date();

  // Mark any expired pending/exhausted challenges OR stale-hash pending challenges as expired
  await SubscriptionConsumptionChallenge.updateMany(
    {
      invoiceId: invoice._id,
      organizationId,
      scope: "invoice_finalization",
      status: { $in: ["pending", "exhausted"] },
      $or: [
        { expiresAt: { $lte: now } },
        { coverageHash: { $ne: coverageSnapshot.coverageHash } },
      ],
    },
    { $set: { status: "expired" } }
  );

  const existingChallenge = await SubscriptionConsumptionChallenge.findOne({
    invoiceId: invoice._id,
    organizationId,
    scope: "invoice_finalization",
    coverageHash: coverageSnapshot.coverageHash,
    status: { $in: ["pending", "in_redemption", "exhausted"] },
    expiresAt: { $gt: now },
  }).sort({ createdAt: -1 });

  if (existingChallenge) {
    if (existingChallenge.status === "in_redemption") {
      throw createAuthError(
        "Subscription verification is currently being processed for this invoice. Please wait.",
        409,
        { errorCode: "VERIFICATION_IN_PROGRESS" }
      );
    }
    if (
      existingChallenge.status === "exhausted" ||
      (existingChallenge.attempts || 0) >= OTP_MAX_ATTEMPTS
    ) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((new Date(existingChallenge.expiresAt).getTime() - now.getTime()) / 1000)
      );
      throw createAuthError(
        "Maximum OTP attempts reached. Wait for challenge expiry or use an authorized manual override.",
        429,
        {
          errorCode: "OTP_MAX_ATTEMPTS_REACHED",
          challengeId: existingChallenge._id.toString(),
          retryAfterSeconds,
          expiresAt: existingChallenge.expiresAt,
        }
      );
    }
    if (existingChallenge.resendAvailableAt && new Date(existingChallenge.resendAvailableAt) > now) {
      const waitSeconds = Math.max(
        1,
        Math.ceil((new Date(existingChallenge.resendAvailableAt).getTime() - now.getTime()) / 1000)
      );
      throw createAuthError(
        `Please wait ${waitSeconds} seconds before requesting a new OTP.`,
        429,
        {
          errorCode: "OTP_RESEND_COOLDOWN",
          challengeId: existingChallenge._id.toString(),
          retryAfterSeconds: waitSeconds,
          resendAvailableAt: existingChallenge.resendAvailableAt,
        }
      );
    }
  }

  const rawOtp = crypto.randomInt(100000, 1000000).toString();
  const otpHash = crypto.createHash("sha256").update(rawOtp).digest("hex");
  const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);
  const resendAvailableAt = new Date(now.getTime() + OTP_RESEND_COOLDOWN_MS);

  const uniqueSubIds = [
    ...new Set(
      coverageSnapshot.unverifiedCoveredLines
        .map((l) => toObjectId(l.appliedSubscriptionId))
        .filter(Boolean)
        .map((id) => id.toString())
    ),
  ].map((id) => new mongoose.Types.ObjectId(id));

  const uniquePlanIds = [
    ...new Set(
      coverageSnapshot.subPlanLines
        .map((l) => toObjectId(l.subscriptionPlanId))
        .filter(Boolean)
        .map((id) => id.toString())
    ),
  ].map((id) => new mongoose.Types.ObjectId(id));

  const uniqueServiceIds = [
    ...new Set(
      coverageSnapshot.unverifiedCoveredLines
        .map((l) => toIdString(l.serviceId))
        .filter(Boolean)
    ),
  ].map((id) => new mongoose.Types.ObjectId(id));

  const lineBindings = coverageSnapshot.unverifiedCoveredLines.map((l) => ({
    appointmentServiceId: toObjectId(l.appointmentServiceId),
    invoiceLineId: toObjectId(l._id),
    serviceId: toObjectId(l.serviceId),
    quantity: Number(l.quantity || 1),
    appliedSubscriptionId: toObjectId(l.appliedSubscriptionId),
    subscriptionPlanId: toObjectId(
      coverageSnapshot.subPlanLines.find((pl) => pl.subscriptionPlanId)?.subscriptionPlanId
    ),
    customerId: customer._id,
  }));

  let challenge;
  let seq = 1;
  let jobId;

  if (existingChallenge && existingChallenge.status === "pending") {
    seq = (existingChallenge.dispatchSeq || 1) + 1;
    jobId = `inv_otp_${existingChallenge._id}_${seq}`;

    // Atomically overwrite otpHash -> immediately invalidates any previously issued OTP!
    challenge = await SubscriptionConsumptionChallenge.findOneAndUpdate(
      {
        _id: existingChallenge._id,
        status: "pending",
        attempts: { $lt: OTP_MAX_ATTEMPTS },
        resendAvailableAt: { $lte: now },
      },
      {
        $set: {
          otpHash,
          coverageHash: coverageSnapshot.coverageHash,
          coverageRevision: coverageSnapshot.coverageRevision,
          subscriptionIds: uniqueSubIds,
          subscriptionPlanIds: uniquePlanIds,
          serviceIds: uniqueServiceIds,
          serviceLines: lineBindings,
          expiresAt,
          resendAvailableAt,
          dispatchJobId: jobId,
          dispatchSeq: seq,
          dispatchStatus: "pending",
          deliveryError: null,
        },
        $inc: { resendCount: 1 },
      },
      { returnDocument: "after" }
    );

    if (!challenge) {
      throw createAuthError(
        "OTP resend conflict detected. Please refresh and try again.",
        409,
        { errorCode: "OTP_RESEND_CONFLICT" }
      );
    }
  } else {
    const newId = new mongoose.Types.ObjectId();
    jobId = `inv_otp_${newId}_${seq}`;
    try {
      challenge = await SubscriptionConsumptionChallenge.create({
        _id: newId,
        organizationId,
        branchId,
        scope: "invoice_finalization",
        appointmentId: null,
        invoiceId: invoice._id,
        coverageHash: coverageSnapshot.coverageHash,
        coverageRevision: coverageSnapshot.coverageRevision,
        subscriptionIds: uniqueSubIds,
        subscriptionPlanIds: uniquePlanIds,
        customerId: customer._id,
        serviceIds: uniqueServiceIds,
        serviceLines: lineBindings,
        otpHash,
        attempts: 0,
        resendCount: 0,
        resendAvailableAt,
        expiresAt,
        status: "pending",
        redemptionState: "pending",
        dispatchJobId: jobId,
        dispatchSeq: seq,
        dispatchStatus: "pending",
      });
    } catch (err) {
      if (err?.code === 11000) {
        throw createAuthError(
          "An active OTP challenge is already in progress for this invoice. Please try again shortly.",
          409,
          { errorCode: "CHALLENGE_CONFLICT" }
        );
      }
      throw err;
    }
  }

  // External SMS dispatch outside any DB transaction!
  const dispatcher = smsSender || ((payload) => smsService.sendOtpSMS(payload));
  let smsResult = null;
  try {
    smsResult = await dispatcher({
      phone: customer.phone,
      otp: rawOtp,
      invoiceId: invoice._id.toString(),
      invoiceNumber: invoice.invoiceNumber,
      challengeId: challenge._id.toString(),
      dispatchSeq: seq,
    });

    if (smsResult && smsResult.success === false) {
      throw createAuthError(
        smsResult.error || "SMS provider rejected OTP dispatch.",
        502
      );
    }

    const nextDispatchStatus = smsResult?.queued ? "queued" : "sent";
    await SubscriptionConsumptionChallenge.updateOne(
      { _id: challenge._id, dispatchJobId: jobId },
      {
        $set: {
          dispatchStatus: nextDispatchStatus,
          lastDispatchedAt: new Date(),
          deliveryError: null,
        },
      }
    );

    await AuditLog.create({
      organizationId,
      branchId,
      actorId: userId,
      action: AUDIT_ACTIONS.SUBSCRIPTION_INVOICE_OTP_SENT,
      entityType: "Invoice",
      entityId: invoice._id,
      description: `Invoice subscription OTP (${nextDispatchStatus}) sent for Invoice #${invoice.invoiceNumber}`,
      metadata: {
        invoiceId: invoice._id,
        challengeId: challenge._id,
        coverageHash: coverageSnapshot.coverageHash,
        dispatchStatus: nextDispatchStatus,
        dispatchSeq: seq,
      },
    }).catch(() => {});

    return {
      alreadyAuthorized: false,
      challengeId: challenge._id.toString(),
      invoiceId: invoice._id.toString(),
      coverageHash: coverageSnapshot.coverageHash,
      coverageRevision: coverageSnapshot.coverageRevision,
      maskedPhone: maskPhone(customer.phone),
      dispatchStatus: nextDispatchStatus,
      expiresAt,
      expiresIn: Math.ceil(OTP_EXPIRY_MS / 1000),
      resendAvailableAt,
      resendAfter: Math.ceil(OTP_RESEND_COOLDOWN_MS / 1000),
      attemptsRemaining: Math.max(0, OTP_MAX_ATTEMPTS - (challenge.attempts || 0)),
      maxAttempts: OTP_MAX_ATTEMPTS,
    };
  } catch (smsErr) {
    const errMsg = smsErr?.message || "SMS delivery failed";
    logger.error(
      `[INVOICE_OTP_SMS_FAILED] invoice=${invoice._id} challenge=${challenge._id}: ${errMsg}`
    );

    // Record failure cleanly and lift cooldown so staff can retry immediately without weakening security
    await SubscriptionConsumptionChallenge.updateOne(
      { _id: challenge._id, dispatchJobId: jobId },
      {
        $set: {
          dispatchStatus: "failed",
          deliveryError: String(errMsg).slice(0, 500),
          resendAvailableAt: new Date(),
        },
      }
    ).catch(() => {});

    await AuditLog.create({
      organizationId,
      branchId,
      actorId: userId,
      action: AUDIT_ACTIONS.SUBSCRIPTION_INVOICE_OTP_FAILED,
      entityType: "Invoice",
      entityId: invoice._id,
      description: `OTP SMS delivery failed for Invoice #${invoice.invoiceNumber}: ${errMsg}`,
      metadata: {
        invoiceId: invoice._id,
        challengeId: challenge._id,
        dispatchStatus: "failed",
        error: errMsg,
      },
    }).catch(() => {});

    throw createAuthError(
      `Failed to send verification OTP via SMS (${errMsg}). Retry or use an authorized manual override.`,
      502,
      {
        errorCode: "SMS_DELIVERY_FAILED",
        challengeId: challenge._id.toString(),
        coverageHash: coverageSnapshot.coverageHash,
        dispatchStatus: "failed",
        deliveryError: errMsg,
        canRetry: true,
        expiresAt,
        resendAfter: 0,
      }
    );
  }
}

/**
 * Verifies an OTP challenge outside the aborting transaction for persistent attempt tracking,
 * then returns the verified challenge data so durable authorization creation commits atomically.
 */
async function validateOtpChallengeInput({
  invoice,
  coverageSnapshot,
  organizationId,
  userId,
  challengeId = null,
  otpCode,
}) {
  if (!otpCode || !String(otpCode).trim()) {
    throw createAuthError("6-digit OTP verification code is required.", 400, {
      errorCode: "OTP_REQUIRED",
    });
  }

  const query = {
    invoiceId: invoice._id,
    organizationId,
    scope: "invoice_finalization",
  };
  if (challengeId) {
    query._id = challengeId;
  }

  const challenge = await SubscriptionConsumptionChallenge.findOne(query).sort({
    createdAt: -1,
  });

  if (!challenge) {
    throw createAuthError(
      "No OTP challenge found for this invoice. Please send an OTP first.",
      400,
      { errorCode: "OTP_CHALLENGE_NOT_FOUND" }
    );
  }

  if (toIdString(challenge.customerId) !== toIdString(invoice.customerId)) {
    throw createAuthError(
      "OTP challenge customer does not match the invoice customer.",
      400,
      { errorCode: "OTP_CUSTOMER_MISMATCH" }
    );
  }

  if (challenge.coverageHash !== coverageSnapshot.coverageHash) {
    throw createAuthError(
      "Invoice subscription coverage changed after this OTP was issued. Please request a new OTP.",
      409,
      { errorCode: "COVERAGE_CHANGED" }
    );
  }

  if (
    challenge.status === "exhausted" ||
    (challenge.attempts || 0) >= OTP_MAX_ATTEMPTS
  ) {
    if (challenge.status !== "exhausted") {
      await SubscriptionConsumptionChallenge.updateOne(
        { _id: challenge._id },
        { $set: { status: "exhausted" } }
      );
    }
    throw createAuthError(
      "Maximum incorrect OTP attempts reached. Wait for expiry or use an authorized manual override.",
      429,
      {
        errorCode: "OTP_MAX_ATTEMPTS_REACHED",
        attemptsRemaining: 0,
      }
    );
  }

  const now = new Date();
  if (challenge.status === "expired" || (challenge.expiresAt && challenge.expiresAt <= now)) {
    if (challenge.status === "pending") {
      await SubscriptionConsumptionChallenge.updateOne(
        { _id: challenge._id, status: "pending" },
        { $set: { status: "expired" } }
      );
    }
    throw createAuthError("OTP has expired. Please request a new OTP.", 400, {
      errorCode: "OTP_EXPIRED",
    });
  }

  if (challenge.status !== "pending") {
    throw createAuthError(
      `OTP challenge is not pending (current status: '${challenge.status}'). Please request a new OTP.`,
      400,
      { errorCode: "OTP_NOT_PENDING" }
    );
  }

  const inputHash = crypto
    .createHash("sha256")
    .update(String(otpCode).trim())
    .digest("hex");
  const inputBuf = Buffer.from(inputHash, "utf8");
  const targetBuf = Buffer.from(challenge.otpHash || "", "utf8");
  const isMatch =
    inputBuf.length === targetBuf.length && crypto.timingSafeEqual(inputBuf, targetBuf);

  if (!isMatch) {
    // Atomic increment outside committing transaction so failed attempts ALWAYS persist even on throw
    const updatedChallenge = await SubscriptionConsumptionChallenge.findOneAndUpdate(
      {
        _id: challenge._id,
        status: "pending",
        attempts: { $lt: OTP_MAX_ATTEMPTS },
      },
      [
        {
          $set: {
            attempts: { $add: ["$attempts", 1] },
            status: {
              $cond: {
                if: { $gte: [{ $add: ["$attempts", 1] }, OTP_MAX_ATTEMPTS] },
                then: "exhausted",
                else: "$status",
              },
            },
          },
        },
      ],
      { returnDocument: "after", updatePipeline: true }
    );

    if (!updatedChallenge) {
      throw createAuthError(
        "Maximum incorrect OTP attempts reached. Wait for expiry or use an authorized manual override.",
        429,
        { errorCode: "OTP_MAX_ATTEMPTS_REACHED", attemptsRemaining: 0 }
      );
    }

    const remaining = Math.max(0, OTP_MAX_ATTEMPTS - (updatedChallenge.attempts || 0));

    await AuditLog.create({
      organizationId,
      branchId: invoice.branchId,
      actorId: userId,
      action: AUDIT_ACTIONS.SUBSCRIPTION_INVOICE_OTP_FAILED,
      entityType: "Invoice",
      entityId: invoice._id,
      description: `Invalid OTP entered for Invoice #${invoice.invoiceNumber}. ${remaining} attempt(s) remaining.`,
      metadata: {
        invoiceId: invoice._id,
        challengeId: challenge._id,
        attempts: updatedChallenge.attempts,
        attemptsRemaining: remaining,
        exhausted: updatedChallenge.status === "exhausted",
      },
    }).catch(() => {});

    if (updatedChallenge.status === "exhausted") {
      throw createAuthError(
        "Invalid OTP. Maximum attempts (5) reached. Please wait for expiry or use an authorized manual override.",
        429,
        {
          errorCode: "OTP_MAX_ATTEMPTS_REACHED",
          attempts: updatedChallenge.attempts,
          attemptsRemaining: 0,
        }
      );
    }

    throw createAuthError(
      `Invalid OTP. ${remaining} attempt(s) remaining.`,
      400,
      {
        errorCode: "INVALID_OTP",
        attempts: updatedChallenge.attempts,
        attemptsRemaining: remaining,
      }
    );
  }

  return challenge;
}

/**
 * Inside transaction `session`, claims the verified OTP challenge and persists a durable InvoiceSubscriptionAuthorization.
 */
export async function commitOtpAuthorizationInSession({
  invoice,
  coverageSnapshot,
  challenge,
  organizationId,
  userId,
  userRole = null,
  session,
}) {
  const now = new Date();
  const claimed = await SubscriptionConsumptionChallenge.findOneAndUpdate(
    {
      _id: challenge._id,
      organizationId,
      invoiceId: invoice._id,
      coverageHash: coverageSnapshot.coverageHash,
      status: "pending",
      attempts: { $lt: OTP_MAX_ATTEMPTS },
      expiresAt: { $gt: now },
    },
    {
      $set: {
        status: "verified",
        verifiedAt: now,
        verifiedBy: userId,
        // Clear TTL expiry once verified so challenge audit link isn't pruned before payment/reconciliation
        expiresAt: null,
      },
    },
    { session, returnDocument: "after" }
  );

  if (!claimed) {
    throw createAuthError(
      "OTP challenge was already consumed, modified, or expired during concurrent verification.",
      409,
      { errorCode: "OTP_CLAIM_CONFLICT" }
    );
  }

  const coveredItems = buildCoveredItemSnapshots(coverageSnapshot);
  const subscriptionIds = [
    ...new Set(coveredItems.map((i) => toIdString(i.appliedSubscriptionId)).filter(Boolean)),
  ].map((id) => new mongoose.Types.ObjectId(id));
  const subscriptionPlanIds = [
    ...new Set(
      coverageSnapshot.subPlanLines.map((l) => toIdString(l.subscriptionPlanId)).filter(Boolean)
    ),
  ].map((id) => new mongoose.Types.ObjectId(id));

  let authDoc;
  try {
    authDoc = await InvoiceSubscriptionAuthorization.create(
      [
        {
          organizationId,
          branchId: invoice.branchId,
          invoiceId: invoice._id,
          customerId: invoice.customerId,
          coverageRevision: coverageSnapshot.coverageRevision,
          coverageHash: coverageSnapshot.coverageHash,
          verificationMethod: "otp",
          challengeId: claimed._id,
          authorizedBy: userId,
          authorizedByRole: userRole || null,
          authorizedPermission: "billing.checkout",
          subscriptionIds,
          subscriptionPlanIds,
          coveredItems,
          status: "active",
          authorizedAt: now,
        },
      ],
      { session }
    );
    authDoc = authDoc[0];
  } catch (err) {
    if (err?.code === 11000) {
      throw createAuthError(
        "Subscription coverage is already authorized for this invoice.",
        409,
        { errorCode: "DUPLICATE_AUTHORIZATION" }
      );
    }
    throw err;
  }

  invoice.subscriptionAuthorizationId = authDoc._id;

  const auditLog = new AuditLog({
    organizationId,
    branchId: invoice.branchId,
    actorId: userId,
    action: AUDIT_ACTIONS.SUBSCRIPTION_INVOICE_OTP_VERIFIED,
    entityType: "Invoice",
    entityId: invoice._id,
    description: `Subscription OTP verified for Invoice #${invoice.invoiceNumber}`,
    metadata: {
      invoiceId: invoice._id,
      customerId: invoice.customerId,
      challengeId: claimed._id,
      authorizationId: authDoc._id,
      coverageHash: coverageSnapshot.coverageHash,
      coverageRevision: coverageSnapshot.coverageRevision,
      coveredServices: coveredItems,
    },
  });
  await auditLog.save({ session });

  return authDoc;
}

/**
 * Checks permission `subscriptions.otp_manual_override` strictly via RBAC (never role name!),
 * validates reason, and creates a durable `manual_override` authorization inside `session`.
 */
export async function authorizeManualOverrideInSession({
  invoice,
  coverageSnapshot,
  manualOverride,
  organizationId,
  callerUser,
  session,
}) {
  const userId = callerUser?.id || callerUser?._id;
  const userRole = callerUser?.role || null;

  const permitted = await hasUserPermission(
    { role: userRole, organizationId },
    MANUAL_OVERRIDE_PERMISSION
  );
  if (!permitted) {
    throw createAuthError(
      `Access denied. Permission '${MANUAL_OVERRIDE_PERMISSION}' is required for manual OTP override.`,
      403,
      { errorCode: "MANUAL_OVERRIDE_FORBIDDEN" }
    );
  }

  const reasonCode = manualOverride?.reasonCode;
  const reasonText = manualOverride?.reasonText
    ? String(manualOverride.reasonText).trim()
    : "";

  if (!reasonCode || !MANUAL_OVERRIDE_REASON_CODES.includes(reasonCode)) {
    throw createAuthError(
      `A valid manual override reason code is required (${MANUAL_OVERRIDE_REASON_CODES.join(", ")}).`,
      400,
      { errorCode: "MANUAL_OVERRIDE_REASON_REQUIRED" }
    );
  }

  if (reasonCode === "operational_exception" && reasonText.length < 5) {
    throw createAuthError(
      "Additional explanation (minimum 5 characters) is required when selecting 'operational_exception'.",
      400,
      { errorCode: "MANUAL_OVERRIDE_DETAILS_REQUIRED" }
    );
  }

  // Prevent duplicate overrides for the same coverageHash
  const existing = await InvoiceSubscriptionAuthorization.findOne({
    invoiceId: invoice._id,
    organizationId,
    coverageHash: coverageSnapshot.coverageHash,
    status: { $in: ["active", "consumed"] },
  }).session(session);

  if (existing) {
    throw createAuthError(
      "An active or consumed subscription authorization already exists for this invoice coverage.",
      409,
      { errorCode: "DUPLICATE_MANUAL_OVERRIDE" }
    );
  }

  // Expire any pending OTP challenge for this invoice
  await SubscriptionConsumptionChallenge.updateMany(
    {
      invoiceId: invoice._id,
      organizationId,
      scope: "invoice_finalization",
      status: { $in: ["pending", "in_redemption"] },
    },
    { $set: { status: "expired" } }
  ).session(session);

  const now = new Date();
  const coveredItems = buildCoveredItemSnapshots(coverageSnapshot);
  const subscriptionIds = [
    ...new Set(coveredItems.map((i) => toIdString(i.appliedSubscriptionId)).filter(Boolean)),
  ].map((id) => new mongoose.Types.ObjectId(id));
  const subscriptionPlanIds = [
    ...new Set(
      coverageSnapshot.subPlanLines.map((l) => toIdString(l.subscriptionPlanId)).filter(Boolean)
    ),
  ].map((id) => new mongoose.Types.ObjectId(id));

  let authDoc;
  try {
    authDoc = await InvoiceSubscriptionAuthorization.create(
      [
        {
          organizationId,
          branchId: invoice.branchId,
          invoiceId: invoice._id,
          customerId: invoice.customerId,
          coverageRevision: coverageSnapshot.coverageRevision,
          coverageHash: coverageSnapshot.coverageHash,
          verificationMethod: "manual_override",
          challengeId: null,
          authorizedBy: userId,
          authorizedByRole: userRole,
          authorizedPermission: MANUAL_OVERRIDE_PERMISSION,
          manualOverrideReasonCode: reasonCode,
          manualOverrideReasonText: reasonText || reasonCode,
          subscriptionIds,
          subscriptionPlanIds,
          coveredItems,
          status: "active",
          authorizedAt: now,
        },
      ],
      { session }
    );
    authDoc = authDoc[0];
  } catch (err) {
    if (err?.code === 11000) {
      throw createAuthError(
        "Duplicate manual override rejected: coverage is already authorized.",
        409,
        { errorCode: "DUPLICATE_MANUAL_OVERRIDE" }
      );
    }
    throw err;
  }

  invoice.subscriptionAuthorizationId = authDoc._id;

  const auditLog = new AuditLog({
    organizationId,
    branchId: invoice.branchId,
    actorId: userId,
    action: AUDIT_ACTIONS.SUBSCRIPTION_INVOICE_MANUAL_OVERRIDE,
    entityType: "Invoice",
    entityId: invoice._id,
    description: `Manual OTP override authorized for Invoice #${invoice.invoiceNumber} (${reasonCode})`,
    metadata: {
      staffUserId: userId,
      staffRole: userRole,
      permissionUsed: MANUAL_OVERRIDE_PERMISSION,
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      customerId: invoice.customerId,
      subscriptionIds,
      subscriptionPlanIds,
      coveredServices: coveredItems,
      reasonCode,
      reasonText: reasonText || null,
      verificationMethod: "manual_override",
      authorizationId: authDoc._id,
      coverageHash: coverageSnapshot.coverageHash,
      timestamp: now.toISOString(),
    },
  });
  await auditLog.save({ session });

  return authDoc;
}

function buildCoveredItemSnapshots(coverageSnapshot) {
  return coverageSnapshot.unverifiedCoveredLines.map((l) => ({
    invoiceLineId: toObjectId(l._id),
    lineType: l.lineType || "service",
    serviceId: toObjectId(l.serviceId),
    serviceName: l.name,
    quantity: Number(l.quantity || 1),
    appliedSubscriptionId: toObjectId(l.appliedSubscriptionId),
    subscriptionPlanId: toObjectId(
      l.appliedSubscriptionId
        ? null
        : coverageSnapshot.subPlanLines.find((pl) => pl.subscriptionPlanId)?.subscriptionPlanId
    ),
    appointmentServiceId: toObjectId(l.appointmentServiceId),
    subscriptionCoveredAmount: Number(l.subscriptionCoveredAmount || 0),
    isSameCartUpsell: !l.appliedSubscriptionId,
  }));
}

/**
 * Resolves existing active durable authorization for the current coverageHash, or creates one
 * atomically inside `session` from pre-validated OTP challenge / manual override input.
 */
export async function resolveOrCreateInvoiceAuthorizationInSession({
  invoice,
  coverageSnapshot,
  organizationId,
  callerUser,
  validatedOtpChallenge = null,
  manualOverride = null,
  authorizationId = null,
  session,
}) {
  const existingQuery = {
    invoiceId: invoice._id,
    organizationId,
    coverageHash: coverageSnapshot.coverageHash,
    status: "active",
  };
  if (authorizationId) {
    existingQuery._id = authorizationId;
  }

  const existingAuth = await InvoiceSubscriptionAuthorization.findOne(existingQuery).session(session);

  if (existingAuth) {
    // Reject attempts to issue a second manual override if already authorized
    if (manualOverride) {
      throw createAuthError(
        "Subscription coverage is already authorized for this invoice.",
        409,
        { errorCode: "DUPLICATE_MANUAL_OVERRIDE" }
      );
    }
    invoice.subscriptionAuthorizationId = existingAuth._id;
    return existingAuth;
  }

  // Check if an authorization existed for an older coverageRevision (meaning invoice edited after verification)
  const staleAuth = await InvoiceSubscriptionAuthorization.findOne({
    invoiceId: invoice._id,
    organizationId,
    status: { $in: ["active", "invalidated"] },
    coverageHash: { $ne: coverageSnapshot.coverageHash },
  })
    .sort({ createdAt: -1 })
    .session(session);

  if (validatedOtpChallenge) {
    return await commitOtpAuthorizationInSession({
      invoice,
      coverageSnapshot,
      challenge: validatedOtpChallenge,
      organizationId,
      userId: callerUser.id || callerUser._id,
      userRole: callerUser.role,
      session,
    });
  }

  if (manualOverride) {
    return await authorizeManualOverrideInSession({
      invoice,
      coverageSnapshot,
      manualOverride,
      organizationId,
      callerUser,
      session,
    });
  }

  if (staleAuth) {
    throw createAuthError(
      "Invoice subscription coverage changed after previous verification. Please verify OTP or re-authorize.",
      409,
      { errorCode: "COVERAGE_CHANGED" }
    );
  }

  throw createAuthError(
    "Subscription OTP verification or authorized manual override is required before finalizing this invoice.",
    400,
    { errorCode: "SUBSCRIPTION_OTP_REQUIRED" }
  );
}

/**
 * Validates OTP outside transaction (if provided in request) and executes verification ->
 * durable InvoiceSubscriptionAuthorization creation inside an atomic transaction.
 */
export async function verifyInvoiceSubscriptionOtpStandalone({
  invoiceId,
  organizationId,
  branchId,
  callerUser,
  challengeId = null,
  otpCode,
  executeTransaction,
}) {
  const userId = callerUser?.id || callerUser?._id;
  const preInvoice = await Invoice.findOne({
    _id: invoiceId,
    organizationId,
    isDeleted: false,
  });

  if (!preInvoice) {
    throw createAuthError("Invoice not found", 404, { errorCode: "INVOICE_NOT_FOUND" });
  }
  if (toIdString(preInvoice.branchId) !== toIdString(branchId)) {
    throw createAuthError("Target branchId does not match invoice branch", 400);
  }
  if (preInvoice.status !== "draft") {
    throw createAuthError(
      `Cannot verify OTP for invoice in '${preInvoice.status}' status.`,
      400
    );
  }

  const preSnapshot = await computeInvoiceCoverageSnapshot(preInvoice, organizationId);
  if (!preSnapshot.requiresVerification) {
    throw createAuthError(
      "Invoice does not contain any unverified subscription-covered services.",
      400,
      { errorCode: "NO_UNVERIFIED_SUBSCRIPTION_LINES" }
    );
  }

  // Validate OTP (increments failed attempts durably outside aborting tx)
  const validatedChallenge = await validateOtpChallengeInput({
    invoice: preInvoice,
    coverageSnapshot: preSnapshot,
    organizationId,
    userId,
    challengeId,
    otpCode,
  });

  return await executeTransaction(async (session) => {
    const invoice = await Invoice.findOne({
      _id: invoiceId,
      organizationId,
      isDeleted: false,
    }).session(session);
    if (!invoice || invoice.status !== "draft") {
      throw createAuthError("Invoice is no longer in draft status.", 409);
    }

    const txSnapshot = await computeInvoiceCoverageSnapshot(invoice, organizationId, session);
    if (txSnapshot.coverageHash !== preSnapshot.coverageHash) {
      throw createAuthError(
        "Invoice subscription coverage changed concurrently. Please request a new OTP.",
        409,
        { errorCode: "COVERAGE_CHANGED" }
      );
    }

    await validateInvoiceCoveredLinesEligibility({
      invoice,
      coverageSnapshot: txSnapshot,
      organizationId,
      branchId,
      session,
    });

    const authDoc = await commitOtpAuthorizationInSession({
      invoice,
      coverageSnapshot: txSnapshot,
      challenge: validatedChallenge,
      organizationId,
      userId,
      userRole: callerUser.role,
      session,
    });

    await invoice.save({ session });
    return {
      authorizationId: authDoc._id.toString(),
      invoiceId: invoice._id.toString(),
      coverageHash: authDoc.coverageHash,
      coverageRevision: authDoc.coverageRevision,
      verificationMethod: authDoc.verificationMethod,
      authorizedAt: authDoc.authorizedAt,
    };
  });
}

/**
 * Authorizes manual override standalone for a draft invoice inside an atomic transaction.
 */
export async function applyManualOverrideStandalone({
  invoiceId,
  organizationId,
  branchId,
  callerUser,
  manualOverride,
  executeTransaction,
}) {
  return await executeTransaction(async (session) => {
    const invoice = await Invoice.findOne({
      _id: invoiceId,
      organizationId,
      isDeleted: false,
    }).session(session);

    if (!invoice) {
      throw createAuthError("Invoice not found", 404, { errorCode: "INVOICE_NOT_FOUND" });
    }
    if (toIdString(invoice.branchId) !== toIdString(branchId)) {
      throw createAuthError("Target branchId does not match invoice branch", 400);
    }
    if (invoice.status !== "draft") {
      throw createAuthError(
        `Manual override is only allowed on draft invoices (current status: '${invoice.status}').`,
        400
      );
    }

    const coverageSnapshot = await computeInvoiceCoverageSnapshot(invoice, organizationId, session);
    if (!coverageSnapshot.requiresVerification) {
      throw createAuthError(
        "Invoice has no unverified subscription-covered services requiring override.",
        400,
        { errorCode: "NO_UNVERIFIED_SUBSCRIPTION_LINES" }
      );
    }

    await validateInvoiceCoveredLinesEligibility({
      invoice,
      coverageSnapshot,
      organizationId,
      branchId,
      session,
    });

    const authDoc = await authorizeManualOverrideInSession({
      invoice,
      coverageSnapshot,
      manualOverride,
      organizationId,
      callerUser,
      session,
    });

    await invoice.save({ session });
    return {
      authorizationId: authDoc._id.toString(),
      invoiceId: invoice._id.toString(),
      coverageHash: authDoc.coverageHash,
      coverageRevision: authDoc.coverageRevision,
      verificationMethod: authDoc.verificationMethod,
      reasonCode: authDoc.manualOverrideReasonCode,
      reasonText: authDoc.manualOverrideReasonText,
      authorizedAt: authDoc.authorizedAt,
    };
  });
}

/**
 * Performs pre-transaction OTP hash validation if OTP credentials were provided directly to finalizeInvoice.
 */
export async function preValidateFinalizeOtpIfProvided({
  invoiceId,
  organizationId,
  branchId,
  userId,
  otpCode,
  challengeId,
}) {
  if (!otpCode) return null;

  const invoice = await Invoice.findOne({
    _id: invoiceId,
    organizationId,
    isDeleted: false,
  });
  if (!invoice) {
    throw createAuthError("Invoice not found", 404);
  }
  if (toIdString(invoice.branchId) !== toIdString(branchId)) {
    throw createAuthError("Target branchId does not match invoice branch", 400);
  }
  if (invoice.status !== "draft") {
    throw createAuthError(
      `Cannot finalize invoice with status '${invoice.status}'. Must be 'draft'.`,
      400
    );
  }

  const coverageSnapshot = await computeInvoiceCoverageSnapshot(invoice, organizationId);
  if (!coverageSnapshot.requiresVerification) {
    return null;
  }

  // If an active durable authorization already exists for this snapshot, skip OTP validation
  const existingAuth = await InvoiceSubscriptionAuthorization.findOne({
    invoiceId: invoice._id,
    organizationId,
    coverageHash: coverageSnapshot.coverageHash,
    status: "active",
  });
  if (existingAuth) {
    return null;
  }

  return await validateOtpChallengeInput({
    invoice,
    coverageSnapshot,
    organizationId,
    userId,
    challengeId,
    otpCode,
  });
}

/**
 * Atomically decrements a subscription entitlement inside `session` using repository locking
 * (`findOneAndUpdate` + `appliedOperations`) and marks `exhausted` when balance hits zero.
 */
export async function atomicDecrementSubscriptionForInvoiceLine({
  subscriptionId,
  organizationId,
  customerId,
  serviceId,
  quantity,
  operationId,
  session,
}) {
  const existingSub = await Subscription.findOne({
    _id: subscriptionId,
    organizationId,
    isDeleted: false,
  }).session(session);

  if (!existingSub) {
    throw createAuthError(`Subscription ${subscriptionId} not found`, 404);
  }

  const hasMembers = Array.isArray(existingSub.members) && existingSub.members.length > 0;
  let updatedSub = null;

  if (hasMembers) {
    updatedSub = await subscriptionRepo.atomicDecrementMemberEntitlement(
      subscriptionId,
      organizationId,
      customerId,
      serviceId,
      quantity,
      session,
      operationId
    );
  } else {
    updatedSub = await subscriptionRepo.atomicDecrementEntitlement(
      subscriptionId,
      organizationId,
      serviceId,
      quantity,
      session,
      operationId
    );
  }

  if (!updatedSub) {
    throw createAuthError(
      "Insufficient subscription entitlement balance or concurrent redemption conflict.",
      409,
      { errorCode: "ENTITLEMENT_CONFLICT" }
    );
  }

  // Update member and root exhaustion status if all entitlements are now 0
  let needsStatusSave = false;
  if (Array.isArray(updatedSub.members) && updatedSub.members.length > 0) {
    for (const m of updatedSub.members) {
      if (
        Array.isArray(m.entitlements) &&
        m.entitlements.length > 0 &&
        m.entitlements.every((e) => Number(e.remainingQuantity || 0) === 0) &&
        m.status !== "exhausted" &&
        m.status !== "cancelled"
      ) {
        m.status = "exhausted";
        needsStatusSave = true;
      }
    }
  }

  const allMembersExhausted =
    Array.isArray(updatedSub.members) && updatedSub.members.length > 0
      ? updatedSub.members.every((m) =>
          (m.entitlements || []).every((e) => Number(e.remainingQuantity || 0) === 0)
        )
      : true;
  const allRootExhausted =
    Array.isArray(updatedSub.entitlements) && updatedSub.entitlements.length > 0
      ? updatedSub.entitlements.every((e) => Number(e.remainingQuantity || 0) === 0)
      : true;

  if (
    allMembersExhausted &&
    allRootExhausted &&
    updatedSub.status !== "exhausted" &&
    updatedSub.status !== "cancelled"
  ) {
    updatedSub.status = "exhausted";
    needsStatusSave = true;
  }

  if (needsStatusSave) {
    await updatedSub.save({ session });
  }

  return updatedSub;
}

/**
 * Returns serialized verification state for an invoice (consumed by GET /billing/invoices/:id UI).
 */
export async function getInvoiceVerificationSummary(invoice, organizationId) {
  const coverageSnapshot = await computeInvoiceCoverageSnapshot(invoice, organizationId);

  const activeAuthorization = await InvoiceSubscriptionAuthorization.findOne({
    invoiceId: invoice._id,
    organizationId,
    coverageHash: coverageSnapshot.coverageHash,
    status: { $in: ["active", "consumed"] },
  })
    .select(
      "verificationMethod authorizedBy authorizedByRole manualOverrideReasonCode manualOverrideReasonText authorizedAt consumedAt status coverageHash coverageRevision"
    )
    .lean();

  const latestChallenge = await SubscriptionConsumptionChallenge.findOne({
    invoiceId: invoice._id,
    organizationId,
    scope: "invoice_finalization",
    coverageHash: coverageSnapshot.coverageHash,
  })
    .sort({ createdAt: -1 })
    .select(
      "status attempts dispatchStatus deliveryError expiresAt resendAvailableAt lastDispatchedAt resendCount"
    )
    .lean();

  const now = new Date();
  const isExpiredChallenge =
    latestChallenge &&
    latestChallenge.status === "pending" &&
    latestChallenge.expiresAt &&
    new Date(latestChallenge.expiresAt) <= now;

  return {
    requiresVerification:
      invoice.status === "draft" &&
      coverageSnapshot.requiresVerification &&
      !activeAuthorization,
    hasUnverifiedCoveredServices: coverageSnapshot.requiresVerification,
    unverifiedCoveredServices: coverageSnapshot.unverifiedCoveredLines.map((l) => ({
      invoiceLineId: toIdString(l._id),
      serviceId: toIdString(l.serviceId),
      serviceName: l.name,
      quantity: Number(l.quantity || 1),
      appliedSubscriptionId: toIdString(l.appliedSubscriptionId),
      subscriptionCoveredAmount: Number(l.subscriptionCoveredAmount || 0),
      isSameCartUpsell: !l.appliedSubscriptionId,
    })),
    preVerifiedServicesCount: coverageSnapshot.preVerifiedLines.length,
    coverageHash: coverageSnapshot.coverageHash,
    coverageRevision: coverageSnapshot.coverageRevision,
    maskedCustomerPhone: maskPhone(invoice.customerId?.phone || invoice.customerSnapshot?.phone),
    authorization: activeAuthorization
      ? {
          id: toIdString(activeAuthorization._id),
          status: activeAuthorization.status,
          verificationMethod: activeAuthorization.verificationMethod,
          reasonCode: activeAuthorization.manualOverrideReasonCode,
          reasonText: activeAuthorization.manualOverrideReasonText,
          authorizedAt: activeAuthorization.authorizedAt,
          consumedAt: activeAuthorization.consumedAt,
        }
      : null,
    activeChallenge: latestChallenge
      ? {
          id: toIdString(latestChallenge._id),
          status: isExpiredChallenge ? "expired" : latestChallenge.status,
          attempts: latestChallenge.attempts || 0,
          attemptsRemaining: Math.max(0, OTP_MAX_ATTEMPTS - (latestChallenge.attempts || 0)),
          maxAttempts: OTP_MAX_ATTEMPTS,
          dispatchStatus: latestChallenge.dispatchStatus,
          deliveryError: latestChallenge.deliveryError,
          expiresAt: latestChallenge.expiresAt,
          resendAvailableAt: latestChallenge.resendAvailableAt,
          resendCount: latestChallenge.resendCount || 0,
        }
      : null,
  };
}
