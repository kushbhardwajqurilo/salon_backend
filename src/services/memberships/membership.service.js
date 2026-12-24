import mongoose from "mongoose";
import { MembershipPlan } from "../../models/memberships/membershipPlan.model.js";
import { CustomerMembership } from "../../models/memberships/customerMembership.model.js";
import { Subscription } from "../../models/subscriptions/subscription.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { Appointment } from "../../models/appointments/appointment.model.js";
import { Service } from "../../models/services/service.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { Sequence } from "../../models/sequence/sequence.model.js";
import { resolveStaffAttribution } from "../billing/staffAttribution.service.js";
import { isServiceEligibleForMembershipBenefits } from "../billing/billing.service.js";
import { calculateAppointmentPricing } from "../../utils/appointmentPricing.js";
import { AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";
import { AuditLog } from "../../models/audit/auditLog.model.js";
import { AppError } from "../../utils/errors.js";
import { runInTransaction } from "../../utils/transaction.js";
import { createOutboxEvent } from "../notifications/outbox.service.js";

class MembershipService {
  /**
   * 1. CREATE MEMBERSHIP PLAN
   */
  async createPlan(data, organizationId, userId) {
    const {
      name,
      code,
      tier,
      description,
      termsAndConditions,
      price,
      validityMonths,
      validityUnit = "months",
      validityDuration = 12,
      maxBeneficiaries = 1,
      benefits,
      beneficiaryPolicy,
      permittedBranchIds = [],
      isCustom = false,
      isActive = true,
    } = data;

    if (code) {
      const existing = await MembershipPlan.findOne({
        organizationId,
        code: code.toUpperCase(),
        isDeleted: false,
      });
      if (existing) {
        throw new AppError(
          `Membership plan with code '${code}' already exists`,
          409,
        );
      }
    }

    const plan = new MembershipPlan({
      organizationId,
      name,
      code: code ? code.toUpperCase() : null,
      tier: tier || "Standard",
      description: description || "",
      termsAndConditions: termsAndConditions || "",
      price,
      validityDuration: validityDuration || validityMonths || 12,
      validityUnit: validityUnit || "months",
      validityMonths: validityMonths || validityDuration || 12,
      maxBeneficiaries,
      benefits: benefits || {},
      beneficiaryPolicy: beneficiaryPolicy || {
        allowMultipleBeneficiaries: maxBeneficiaries > 1,
        maxBeneficiaries,
        payerMustBeBeneficiary: false,
        allowBeneficiaryChanges: true,
      },
      permittedBranchIds,
      isCustom: Boolean(isCustom),
      isActive,
      createdBy: userId,
    });

    await plan.save();
    return plan;
  }

  /**
   * 2. LIST MEMBERSHIP PLANS
   */
  async listPlans(filter = {}, organizationId) {
    const query = { organizationId, isDeleted: false };
    if (filter.isCustom !== undefined) {
      query.isCustom = filter.isCustom === "true" || filter.isCustom === true;
    } else if (
      filter.includeCustom !== "true" &&
      filter.includeCustom !== true
    ) {
      // Default: exclude custom one-off plans from the general catalog so they don't pollute the catalog
      query.isCustom = { $ne: true };
    }
    if (filter.isActive !== undefined) {
      query.isActive = filter.isActive === "true" || filter.isActive === true;
    }
    if (filter.tier) {
      query.tier = filter.tier;
    }
    if (filter.search) {
      query.$or = [
        { name: { $regex: filter.search, $options: "i" } },
        { code: { $regex: filter.search, $options: "i" } },
      ];
    }

    const page = Math.max(1, parseInt(filter.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(filter.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const [plans, total] = await Promise.all([
      MembershipPlan.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      MembershipPlan.countDocuments(query),
    ]);

    return {
      plans: plans.map((p) => ({ ...p, id: p._id.toString() })),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * 3. GET MEMBERSHIP PLAN BY ID
   */
  async getPlanById(planId, organizationId) {
    const plan = await MembershipPlan.findOne({
      _id: planId,
      organizationId,
      isDeleted: false,
    });
    if (!plan) {
      throw new AppError("Membership plan not found", 404);
    }
    return plan;
  }

  /**
   * 4. UPDATE MEMBERSHIP PLAN
   */
  async updatePlan(planId, updates, organizationId, userId) {
    const plan = await MembershipPlan.findOne({
      _id: planId,
      organizationId,
      isDeleted: false,
    });
    if (!plan) {
      throw new AppError("Membership plan not found", 404);
    }

    if (updates.code && updates.code.toUpperCase() !== plan.code) {
      const existing = await MembershipPlan.findOne({
        _id: { $ne: plan._id },
        organizationId,
        code: updates.code.toUpperCase(),
        isDeleted: false,
      });
      if (existing) {
        throw new AppError(
          `Membership plan with code '${updates.code}' already exists`,
          409,
        );
      }
      plan.code = updates.code.toUpperCase();
    }

    if (updates.name !== undefined) plan.name = updates.name;
    if (updates.tier !== undefined) plan.tier = updates.tier;
    if (updates.description !== undefined)
      plan.description = updates.description;
    if (updates.termsAndConditions !== undefined)
      plan.termsAndConditions = updates.termsAndConditions;
    if (updates.price !== undefined) plan.price = updates.price;
    if (updates.validityMonths !== undefined) {
      plan.validityMonths = updates.validityMonths;
      plan.validityDuration =
        updates.validityDuration || updates.validityMonths;
    }
    if (updates.validityUnit !== undefined)
      plan.validityUnit = updates.validityUnit;
    if (updates.validityDuration !== undefined) {
      plan.validityDuration = updates.validityDuration;
      if (plan.validityUnit === "months")
        plan.validityMonths = updates.validityDuration;
    }
    if (updates.maxBeneficiaries !== undefined) {
      plan.maxBeneficiaries = updates.maxBeneficiaries;
      if (plan.beneficiaryPolicy) {
        plan.beneficiaryPolicy.maxBeneficiaries = updates.maxBeneficiaries;
        plan.beneficiaryPolicy.allowMultipleBeneficiaries =
          updates.maxBeneficiaries > 1;
      }
    }
    if (updates.beneficiaryPolicy !== undefined) {
      plan.beneficiaryPolicy = {
        ...plan.beneficiaryPolicy,
        ...updates.beneficiaryPolicy,
      };
    }
    if (updates.benefits !== undefined)
      plan.benefits = { ...plan.benefits, ...updates.benefits };
    if (updates.permittedBranchIds !== undefined)
      plan.permittedBranchIds = updates.permittedBranchIds;
    if (updates.isActive !== undefined) plan.isActive = updates.isActive;
    plan.updatedBy = userId;

    await plan.save();
    return plan;
  }

  /**
   * 4b. DUPLICATE MEMBERSHIP PLAN
   */
  async duplicatePlan(planId, organizationId, userId) {
    const original = await MembershipPlan.findOne({
      _id: planId,
      organizationId,
      isDeleted: false,
    });
    if (!original) {
      throw new AppError("Original membership plan not found", 404);
    }

    const timestamp = Date.now().toString().slice(-4);
    const newPlan = new MembershipPlan({
      organizationId,
      name: `${original.name} (Copy)`,
      code: original.code ? `${original.code}_${timestamp}` : null,
      tier: original.tier,
      description: original.description,
      termsAndConditions: original.termsAndConditions,
      price: original.price,
      validityDuration: original.validityDuration || 12,
      validityUnit: original.validityUnit || "months",
      validityMonths: original.validityMonths,
      maxBeneficiaries: original.maxBeneficiaries,
      beneficiaryPolicy: original.beneficiaryPolicy,
      benefits: original.benefits,
      permittedBranchIds: original.permittedBranchIds,
      isActive: false, // Default duplicated plan to inactive until configured
      createdBy: userId,
    });

    await newPlan.save();
    return newPlan;
  }

  /**
   * 5. SOFT-DELETE PLAN
   */
  async deletePlan(planId, organizationId, userId) {
    const plan = await MembershipPlan.findOne({
      _id: planId,
      organizationId,
      isDeleted: false,
    });
    if (!plan) {
      throw new AppError("Membership plan not found", 404);
    }

    plan.isDeleted = true;
    plan.isActive = false;
    plan.updatedBy = userId;
    await plan.save();
    return {
      success: true,
      message: "Membership plan deactivated successfully",
    };
  }

  /**
   * 6. LIST CUSTOMER MEMBERSHIPS (With Payer & Beneficiary distinctions)
   */
  async listCustomerMemberships(filter = {}, organizationId) {
    const query = { organizationId, isDeleted: false };

    if (filter.customerId && filter.payerCustomerId) {
      query.$or = [
        { customerId: filter.customerId },
        { "members.customerId": filter.customerId },
        { payerCustomerId: filter.payerCustomerId },
      ];
    } else if (filter.customerId) {
      query.$or = [
        { customerId: filter.customerId },
        { "members.customerId": filter.customerId },
      ];
    } else if (filter.payerCustomerId) {
      query.payerCustomerId = filter.payerCustomerId;
    }
    if (filter.status) {
      query.status =
        filter.status === "active"
          ? { $in: ["active", "pending_payment"] }
          : filter.status;
    }
    if (filter.membershipPlanId) {
      query.membershipPlanId = filter.membershipPlanId;
    }
    if (filter.search) {
      const searchRegex = new RegExp(
        filter.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        "i",
      );
      const matchingCustomers = await Customer.find({
        organizationId,
        isDeleted: false,
        $or: [
          { name: searchRegex },
          { phone: searchRegex },
          { email: searchRegex },
        ],
      })
        .select("_id")
        .lean();
      const matchingCustomerIds = matchingCustomers.map((c) => c._id);

      const searchOr = [
        { membershipCode: searchRegex },
        { "planSnapshot.name": searchRegex },
      ];
      if (matchingCustomerIds.length > 0) {
        searchOr.push(
          { customerId: { $in: matchingCustomerIds } },
          { payerCustomerId: { $in: matchingCustomerIds } },
          { "members.customerId": { $in: matchingCustomerIds } },
        );
      }

      if (query.$or) {
        query.$and = [{ $or: query.$or }, { $or: searchOr }];
        delete query.$or;
      } else {
        query.$or = searchOr;
      }
    }

    const page = Math.max(1, parseInt(filter.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(filter.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const [memberships, total] = await Promise.all([
      CustomerMembership.find(query)
        .populate("customerId", "name phone email")
        .populate("payerCustomerId", "name phone email")
        .populate("members.customerId", "name phone email")
        .populate("membershipPlanId", "name code tier price maxBeneficiaries")
        .populate(
          "invoiceId",
          "invoiceNumber paymentStatus payableAmount amountPaid",
        )
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      CustomerMembership.countDocuments(query),
    ]);

    return {
      memberships: memberships.map((m) => ({ ...m, id: m._id.toString() })),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * 7. GET CUSTOMER MEMBERSHIP BY ID
   */
  async getCustomerMembershipById(membershipId, organizationId) {
    const membership = await CustomerMembership.findOne({
      _id: membershipId,
      organizationId,
      isDeleted: false,
    })
      .populate("customerId", "name phone email")
      .populate("payerCustomerId", "name phone email")
      .populate(
        "membershipPlanId",
        "name code tier price benefits permittedBranchIds maxBeneficiaries",
      )
      .populate(
        "invoiceId",
        "invoiceNumber paymentStatus payableAmount amountPaid",
      );

    if (!membership) {
      throw new AppError("Customer membership not found", 404);
    }
    return membership;
  }

  /**
   * 8. CANCEL / DEACTIVATE AN INDIVIDUAL BENEFICIARY MEMBERSHIP
   */
  async cancelBeneficiaryMembership(
    membershipId,
    { reason },
    organizationId,
    userId,
  ) {
    return runInTransaction(async (session) => {
      const membership = await CustomerMembership.findOne({
        $or: [{ _id: membershipId }, { "members._id": membershipId }],
        organizationId,
        isDeleted: false,
      }).session(session);

      if (!membership) {
        throw new AppError("Customer membership not found", 404);
      }

      const matchedSubMember =
        membership._id.toString() !== membershipId.toString() &&
        Array.isArray(membership.members)
          ? membership.members.find(
              (m) => m._id && m._id.toString() === membershipId.toString(),
            )
          : null;

      if (matchedSubMember && !matchedSubMember.isPrimary) {
        if (matchedSubMember.status === "cancelled") {
          throw new AppError("Beneficiary is already cancelled", 400);
        }
        matchedSubMember.status = "cancelled";
        await membership.save({ session });
        await this.syncUnbilledAppointmentsForCustomer(
          matchedSubMember.customerId,
          organizationId,
          { session },
        );
        return membership;
      }

      if (membership.status === "cancelled") {
        throw new AppError("Membership is already cancelled", 400);
      }

      let linkedInvoice = null;
      if (membership.invoiceId) {
        linkedInvoice = await Invoice.findOne({
          _id: membership.invoiceId,
          organizationId,
          isDeleted: false,
        }).session(session);

        if (
          linkedInvoice &&
          linkedInvoice.status !== "cancelled" &&
          ((linkedInvoice.amountPaid || 0) > 0 ||
            linkedInvoice.paymentStatus === "partial" ||
            linkedInvoice.paymentStatus === "paid")
        ) {
          throw new AppError(
            `Cannot cancel membership because its invoice (${linkedInvoice.invoiceNumber}) has collected payments (${linkedInvoice.amountPaid || 0}). Void all payments on the associated invoice first.`,
            400,
          );
        }
      }

      membership.status = "cancelled";
      membership.cancelledAt = new Date();
      membership.cancelledBy = userId;
      membership.cancellationReason = reason;
      if (Array.isArray(membership.members)) {
        membership.members.forEach((m) => {
          m.status = "cancelled";
        });
      }

      await membership.save({ session });

      if (
        linkedInvoice &&
        linkedInvoice.paymentStatus === "unpaid" &&
        linkedInvoice.status !== "cancelled"
      ) {
        const activeLines = (linkedInvoice.lines || []).filter(
          (l) => !l.isDeleted,
        );
        const isTargetMembershipLine = (l) =>
          l.lineType === "membership" &&
          (String(l.customerMembershipId || "") === String(membership._id) ||
            String(l.membershipPurchaseId || "") === String(membership._id));

        const remainingLines = activeLines.filter(
          (l) => !isTargetMembershipLine(l),
        );

        if (
          linkedInvoice.invoiceType === "combined" ||
          remainingLines.length > 0
        ) {
          for (const line of linkedInvoice.lines || []) {
            if (!line.isDeleted && isTargetMembershipLine(line)) {
              line.isDeleted = true;
              line.deletedAt = new Date();
              line.deletedBy = userId;
            }
          }

          if (
            String(linkedInvoice.customerMembershipId || "") ===
            String(membership._id)
          ) {
            linkedInvoice.customerMembershipId = null;
            linkedInvoice.membershipPlanId = null;
            linkedInvoice.membershipPurchaseId = null;
            linkedInvoice.membershipCode = null;
          }
          if (Array.isArray(linkedInvoice.customerMembershipIds)) {
            linkedInvoice.customerMembershipIds =
              linkedInvoice.customerMembershipIds.filter(
                (id) => String(id) !== String(membership._id),
              );
          }

          const subtotal = remainingLines.reduce(
            (sum, l) => sum + (l.lineTotal || 0),
            0,
          );
          const lineDiscountsTotal = remainingLines.reduce(
            (sum, l) => sum + (l.lineDiscountTotal || 0),
            0,
          );
          const invoiceDiscountsTotal =
            linkedInvoice.invoiceDiscountsTotal || 0;
          const discountTotal = lineDiscountsTotal + invoiceDiscountsTotal;
          const subscriptionCoveredAmount = remainingLines.reduce(
            (sum, l) => sum + (l.subscriptionCoveredAmount || 0),
            0,
          );
          const loyaltyDiscountAmount =
            linkedInvoice.loyaltyDiscountAmount || 0;
          const grossPayable = Math.max(0, subtotal - discountTotal);
          const payableAmount = Math.max(
            0,
            grossPayable - subscriptionCoveredAmount - loyaltyDiscountAmount,
          );
          const amountPaid = linkedInvoice.amountPaid || 0;

          linkedInvoice.subtotal = subtotal;
          linkedInvoice.lineDiscountsTotal = lineDiscountsTotal;
          linkedInvoice.discountTotal = discountTotal;
          linkedInvoice.grossPayable = grossPayable;
          linkedInvoice.subscriptionCoveredAmount = subscriptionCoveredAmount;
          linkedInvoice.payableAmount = payableAmount;
          linkedInvoice.amountDue = Math.max(0, payableAmount - amountPaid);
          linkedInvoice.paymentStatus =
            payableAmount <= 0 || amountPaid >= payableAmount
              ? "paid"
              : amountPaid > 0
                ? "partial"
                : "unpaid";
          const planCancelNote = `[Plan Cancelled]: Membership ${membership.membershipCode || membership._id} was cancelled and removed from this invoice; totals recalculated.`;
          linkedInvoice.notes = linkedInvoice.notes
            ? `${linkedInvoice.notes}\n${planCancelNote}`
            : planCancelNote;

          await linkedInvoice.save({ session });
        } else {
          linkedInvoice.status = "cancelled";
          linkedInvoice.cancelledAt = new Date();
          linkedInvoice.cancelledBy = userId;
          linkedInvoice.cancellationReason =
            reason || `Membership ${membership._id} cancelled`;
          await linkedInvoice.save({ session });
        }
      }

      await this.syncUnbilledAppointmentsForMembership(
        membership,
        organizationId,
        { session },
      );

      const { billingService } = await import("../billing/billing.service.js");
      await billingService.reapplyBestBenefitsToUnpaidInvoicesForCancelledPlan({
        organizationId,
        customerId: membership.customerId,
        cancelledMembershipId: membership._id,
        session,
      });
      return membership;
    });
  }

  /**
   * 8b. SUSPEND BENEFICIARY MEMBERSHIP
   */
  async suspendBeneficiaryMembership(
    membershipId,
    { reason },
    organizationId,
    userId,
  ) {
    const membership = await CustomerMembership.findOne({
      _id: membershipId,
      organizationId,
      isDeleted: false,
    });

    if (!membership) {
      throw new AppError("Customer membership not found", 404);
    }

    if (membership.status !== "active") {
      throw new AppError(
        `Cannot suspend membership with status '${membership.status}'. Must be active.`,
        400,
      );
    }

    membership.status = "suspended";
    membership.suspendedAt = new Date();
    membership.suspendedBy = userId;
    membership.suspensionReason = reason;

    await membership.save();

    if (membership.invoiceId) {
      const linkedInvoice = await Invoice.findOne({
        _id: membership.invoiceId,
        organizationId,
      });
      if (
        linkedInvoice &&
        linkedInvoice.paymentStatus === "unpaid" &&
        linkedInvoice.status !== "cancelled" &&
        (!linkedInvoice.items || linkedInvoice.items.length === 0) &&
        (!linkedInvoice.subscriptionLines ||
          linkedInvoice.subscriptionLines.length === 0) &&
        (!linkedInvoice.membershipLines ||
          linkedInvoice.membershipLines.length <= 1)
      ) {
        linkedInvoice.status = "cancelled";
        await linkedInvoice.save();
      }
    }

    await this.syncUnbilledAppointmentsForMembership(membership, organizationId);
    return membership;
  }

  /**
   * 8c. REACTIVATE SUSPENDED BENEFICIARY MEMBERSHIP
   */
  async reactivateBeneficiaryMembership(membershipId, organizationId, userId) {
    const membership = await CustomerMembership.findOne({
      _id: membershipId,
      organizationId,
      isDeleted: false,
    });

    if (!membership) {
      throw new AppError("Customer membership not found", 404);
    }

    if (membership.status !== "suspended") {
      throw new AppError(
        `Cannot reactivate membership with status '${membership.status}'. Must be suspended.`,
        400,
      );
    }

    // Check if expiry date has passed while suspended
    if (new Date(membership.endDate) < new Date()) {
      membership.status = "expired";
      await membership.save();
      throw new AppError(
        "Membership has expired while suspended and cannot be reactivated.",
        400,
      );
    }

    membership.status = "active";
    membership.reactivatedAt = new Date();
    membership.suspendedAt = null;
    membership.suspendedBy = null;
    membership.suspensionReason = null;

    await membership.save();

    if (membership.invoiceId) {
      const linkedInvoice = await Invoice.findOne({
        _id: membership.invoiceId,
        organizationId,
      });
      if (
        linkedInvoice &&
        linkedInvoice.paymentStatus === "unpaid" &&
        linkedInvoice.status !== "cancelled" &&
        (!linkedInvoice.items || linkedInvoice.items.length === 0) &&
        (!linkedInvoice.subscriptionLines ||
          linkedInvoice.subscriptionLines.length === 0) &&
        (!linkedInvoice.membershipLines ||
          linkedInvoice.membershipLines.length <= 1)
      ) {
        linkedInvoice.status = "cancelled";
        await linkedInvoice.save();
      }
    }

    await this.syncUnbilledAppointmentsForMembership(membership, organizationId);
    return membership;
  }

  async syncUnbilledAppointmentsForMembership(
    membership,
    organizationId,
    options = {},
  ) {
    if (!membership) return;
    const customerIds =
      Array.isArray(membership.members) && membership.members.length > 0
        ? [
            ...new Set(
              [
                membership.customerId,
                ...membership.members.map((m) => m.customerId),
              ]
                .filter(Boolean)
                .map((id) => id.toString()),
            ),
          ]
        : [membership.customerId].filter(Boolean);
    for (const cId of customerIds) {
      await this.syncUnbilledAppointmentsForCustomer(
        cId,
        organizationId,
        options,
      );
    }
  }

  /**
   * Re-evaluates membership discounts on unbilled, non-terminal appointments
   * (scheduled, in_progress, and unbilled completed — excluding cancelled, no_show,
   * and completed appointments that already have a finalized invoice)
   * for a customer after a membership is cancelled, suspended, or updated.
   */
  async syncUnbilledAppointmentsForCustomer(
    customerId,
    organizationId,
    options = {},
  ) {
    if (!customerId || !organizationId) return;
    const session = options.session || null;

    const candidateAppointments = await Appointment.find({
      organizationId,
      customerId,
      isDeleted: { $ne: true },
      status: {
        $in: ["scheduled", "in_progress", "completed"],
      },
    }).session(session);

    if (candidateAppointments.length === 0) return;

    const candidateAptIds = candidateAppointments.map((a) => a._id);
    const activeInvoices = await Invoice.find({
      organizationId,
      appointmentId: { $in: candidateAptIds },
      status: { $ne: "cancelled" },
      isDeleted: { $ne: true },
    }).session(session);

    const finalizedAppointmentIds = new Set(
      activeInvoices
        .filter((inv) => inv.status !== "draft" && inv.appointmentId)
        .map((inv) => inv.appointmentId.toString()),
    );

    const draftInvoiceByAppointmentId = new Map();
    for (const inv of activeInvoices) {
      if (inv.status === "draft" && inv.appointmentId) {
        draftInvoiceByAppointmentId.set(inv.appointmentId.toString(), inv);
      }
    }

    const unbilledAppointments = candidateAppointments.filter(
      (a) => !finalizedAppointmentIds.has(a._id.toString()),
    );

    if (unbilledAppointments.length === 0) return;

    const serviceIds = [
      ...new Set(
        unbilledAppointments
          .flatMap((apt) => apt.services || [])
          .map((s) => s.serviceId?.toString())
          .filter(Boolean),
      ),
    ];
    let dbServicesQuery = Service.find({
      _id: { $in: serviceIds },
      organizationId,
    }).select("_id categoryId");
    if (session) dbServicesQuery = dbServicesQuery.session(session);
    const dbServices = serviceIds.length ? await dbServicesQuery.lean() : [];
    const categoryByServiceId = new Map(
      dbServices.map((ds) => [ds._id.toString(), ds.categoryId]),
    );

    let billingServiceRef = null;
    const getBillingService = async () => {
      if (!billingServiceRef) {
        const mod = await import("../billing/billing.service.js");
        billingServiceRef = mod.billingService;
      }
      return billingServiceRef;
    };

    for (const apt of unbilledAppointments) {
      const priorMembershipDiscount = (apt.services || []).reduce(
        (sum, s) =>
          sum +
          (s.appliedSubscriptionId || s.isRedeemedViaSubscription
            ? 0
            : Number(s.membershipDiscountAmount || 0)),
        0,
      );
      const preservedManualDiscount =
        apt.pricing?.manualDiscountAmount !== undefined &&
        apt.pricing?.manualDiscountAmount !== null
          ? Number(apt.pricing.manualDiscountAmount) || 0
          : Math.max(
              0,
              Number(apt.pricing?.discount || 0) - priorMembershipDiscount,
            );

      const branchIdStr = apt.branchId?.toString();
      const eligibleMemberships = await this.resolveActiveMembershipsForCustomerWithBenefits(
        customerId,
        branchIdStr,
        organizationId,
        session,
      );

      let subscriptionServiceRef = null;
      const getSubscriptionService = async () => {
        if (!subscriptionServiceRef) {
          const mod = await import("../subscriptions/subscription.service.js");
          subscriptionServiceRef = mod.subscriptionService;
        }
        return subscriptionServiceRef;
      };

      for (const line of apt.services || []) {
        // Re-evaluate earliest-expiring eligible subscription (FEFO) for unredeemed, non-opted-out lines
        if (
          !line.isRedeemedViaSubscription &&
          !line.subscriptionOptOut &&
          line.serviceId
        ) {
          const subSvc = await getSubscriptionService();
          const fefoSub = await subSvc.findEligibleSubscriptionForService(
            customerId,
            line.serviceId,
            branchIdStr,
            organizationId,
            session,
          );
          if (fefoSub) {
            line.appliedSubscriptionId = fefoSub._id;
            line.subscriptionCode = fefoSub.subscriptionCode || null;
          } else {
            line.appliedSubscriptionId = null;
            line.subscriptionCode = null;
          }
        }

        // Never overwrite subscription selection, opt-out, or redemption status from membership sync.
        if (line.appliedSubscriptionId || line.isRedeemedViaSubscription) {
          line.appliedCustomerMembershipId = null;
          line.membershipCode = null;
          line.membershipDiscountPercentage = 0;
          line.membershipDiscountAmount = 0;
          continue;
        }

        // Preserve explicit membership opt-out.
        if (line.membershipOptOut) {
          line.appliedCustomerMembershipId = null;
          line.membershipCode = null;
          line.membershipDiscountPercentage = 0;
          line.membershipDiscountAmount = 0;
          continue;
        }

        const isCustom = line.serviceType === "custom" || !line.serviceId;
        const serviceCtx = isCustom
          ? null
          : {
              _id: line.serviceId,
              categoryId: line.serviceId
                ? categoryByServiceId.get(line.serviceId.toString())
                : undefined,
            };

        const isLineEligibleForBenefits = (benefits) => {
          const pct = Number(benefits?.serviceDiscountPercentage || 0);
          if (pct <= 0) return false;
          if (isCustom) return true;
          return isServiceEligibleForMembershipBenefits(serviceCtx, benefits);
        };

        let chosenEntry = null;
        if (line.appliedCustomerMembershipId) {
          const existingIdStr = line.appliedCustomerMembershipId.toString();
          const preserved = eligibleMemberships.find(
            (entry) =>
              entry.membership._id.toString() === existingIdStr &&
              isLineEligibleForBenefits(entry.benefits),
          );
          if (preserved) {
            chosenEntry = preserved;
          }
        }

        if (!chosenEntry) {
          chosenEntry =
            eligibleMemberships.find((entry) =>
              isLineEligibleForBenefits(entry.benefits),
            ) || null;
        }

        if (chosenEntry) {
          const discountPct = Number(
            chosenEntry.benefits?.serviceDiscountPercentage || 0,
          );
          line.appliedCustomerMembershipId = chosenEntry.membership._id;
          line.membershipCode = chosenEntry.membership.membershipCode;
          line.membershipDiscountPercentage = discountPct;
          line.membershipDiscountAmount = Number(
            (((Number(line.price) || 0) * discountPct) / 100).toFixed(2),
          );
        } else {
          line.appliedCustomerMembershipId = null;
          line.membershipCode = null;
          line.membershipDiscountPercentage = 0;
          line.membershipDiscountAmount = 0;
        }
      }

      apt.pricing = calculateAppointmentPricing({
        services: apt.services || [],
        manualDiscountAmount: preservedManualDiscount,
      });
      await apt.save(session ? { session } : undefined);

      // Sync any unfinalized draft invoice linked to this unbilled appointment
      const draftInvoice = draftInvoiceByAppointmentId.get(apt._id.toString());
      if (draftInvoice) {
        const billingService = await getBillingService();
        let draftChanged = false;
        for (const aptLine of apt.services || []) {
          const invLine = (draftInvoice.lines || []).find(
            (l) =>
              l.lineType === "service" &&
              l.appointmentServiceId &&
              aptLine._id &&
              l.appointmentServiceId.toString() === aptLine._id.toString(),
          );
          if (invLine && !invLine.isCoveredBySubscription) {
            const nextMemId = aptLine.appliedCustomerMembershipId || null;
            const nextMemAmt = Number(aptLine.membershipDiscountAmount || 0);
            const nextIsDiscounted = Boolean(nextMemId && nextMemAmt > 0);
            if (
              (invLine.appliedCustomerMembershipId?.toString() || null) !==
                (nextMemId?.toString() || null) ||
              Number(invLine.membershipDiscountAmount || 0) !== nextMemAmt ||
              Boolean(invLine.isDiscountedByMembership) !== nextIsDiscounted
            ) {
              invLine.appliedCustomerMembershipId = nextMemId;
              invLine.isDiscountedByMembership = nextIsDiscounted;
              invLine.membershipDiscountAmount = nextMemAmt;
              if (!nextIsDiscounted) {
                invLine.membershipBenefitSourceLineId = null;
              }
              draftChanged = true;
            }
          }
        }
        if (draftChanged) {
          const financials = billingService.recalculateInvoiceFinancials(
            draftInvoice.lines,
            draftInvoice.appliedDiscounts || [],
            draftInvoice.loyaltyDiscountAmount || 0,
            draftInvoice.amountPaid || 0,
          );
          draftInvoice.appointmentPricingSnapshot =
            billingService.buildAppointmentPricingSnapshot(apt);
          draftInvoice.subtotal = financials.subtotal;
          draftInvoice.subscriptionCoveredAmount =
            financials.subscriptionCoveredAmount;
          draftInvoice.lineDiscountsTotal = financials.lineDiscountsTotal;
          draftInvoice.invoiceDiscountsTotal = financials.invoiceDiscountsTotal;
          draftInvoice.discountTotal = financials.discountTotal;
          draftInvoice.grossPayable = financials.grossPayable;
          draftInvoice.payableAmount = financials.payableAmount;
          draftInvoice.amountDue = financials.amountDue;
          draftInvoice.paymentStatus = financials.paymentStatus;
          await draftInvoice.save(session ? { session } : undefined);
        }
      }
    }
  }

  /**
   * 8d. MEMBERSHIP REPORTING & ANALYTICS
   */
  async getMembershipReports(filter = {}, organizationId) {
    const query = { organizationId, isDeleted: false };
    if (filter.branchId && filter.branchId !== "all") {
      query.$or = [
        { permittedBranchIds: { $exists: false } },
        { permittedBranchIds: { $size: 0 } },
        { permittedBranchIds: filter.branchId },
      ];
    }

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const thirtyDaysFromNow = new Date(
      now.getTime() + 30 * 24 * 60 * 60 * 1000,
    );

    const [
      totalMemberships,
      activeCount,
      expiredCount,
      cancelledCount,
      suspendedCount,
      pendingPaymentCount,
      soldThisMonthCount,
      expiringSoonCount,
      plansCount,
    ] = await Promise.all([
      CustomerMembership.countDocuments(query),
      CustomerMembership.countDocuments({
        ...query,
        status: { $in: ["active", "pending_payment"] },
      }),
      CustomerMembership.countDocuments({ ...query, status: "expired" }),
      CustomerMembership.countDocuments({ ...query, status: "cancelled" }),
      CustomerMembership.countDocuments({ ...query, status: "suspended" }),
      CustomerMembership.countDocuments({
        ...query,
        status: "pending_payment",
      }),
      CustomerMembership.countDocuments({
        ...query,
        createdAt: { $gte: startOfMonth },
      }),
      CustomerMembership.countDocuments({
        ...query,
        status: { $in: ["active", "pending_payment"] },
        endDate: { $gte: now, $lte: thirtyDaysFromNow },
      }),
      MembershipPlan.countDocuments({
        organizationId,
        isDeleted: false,
        isCustom: { $ne: true },
      }),
    ]);

    // Unique beneficiaries count
    const uniqueBeneficiaries = await CustomerMembership.distinct(
      "customerId",
      query,
    );

    // Calculate total revenue from active/paid memberships
    const aggMatch = {
      organizationId: new mongoose.Types.ObjectId(organizationId),
      isDeleted: false,
      status: { $in: ["active", "expired"] },
    };
    if (filter.branchId && filter.branchId !== "all") {
      aggMatch.$or = [
        { permittedBranchIds: { $exists: false } },
        { permittedBranchIds: { $size: 0 } },
        { permittedBranchIds: new mongoose.Types.ObjectId(filter.branchId) },
      ];
    }

    const revenueAgg = await CustomerMembership.aggregate([
      { $match: aggMatch },
      { $group: { _id: null, totalRevenue: { $sum: "$planSnapshot.price" } } },
    ]);
    const totalRevenue = revenueAgg[0]?.totalRevenue || 0;

    return {
      totalMemberships,
      activeMemberships: activeCount,
      expiredMemberships: expiredCount,
      cancelledMemberships: cancelledCount,
      suspendedMemberships: suspendedCount,
      pendingPaymentCount,
      soldThisMonthCount,
      expiringSoonCount,
      totalRevenue,
      uniqueBeneficiariesCount: uniqueBeneficiaries.length,
      activePlansCount: plansCount,
    };
  }

  /**
   * 9. RESOLVE ACTIVE MEMBERSHIP & BENEFITS FOR A BENEFICIARY (Discount lookup)
   */
  getEffectiveMembershipBenefitsForCustomer(membership, customerId, branchId = null) {
    if (!membership || membership.isDeleted) return null;
    if (!["active", "pending_payment"].includes(membership.status)) return null;

    const now = new Date();
    if (membership.startDate && new Date(membership.startDate) > now) return null;
    if (membership.endDate && new Date(membership.endDate) < now) return null;

    const rawBranchId = branchId?._id ?? branchId;
    const branchIdStr = rawBranchId ? rawBranchId.toString() : null;
    if (
      branchIdStr &&
      Array.isArray(membership.permittedBranchIds) &&
      membership.permittedBranchIds.length > 0 &&
      !membership.permittedBranchIds.some((b) => b.toString() === branchIdStr)
    ) {
      return null;
    }

    const rawCustomerId = customerId?._id ?? customerId;
    const custIdStr = rawCustomerId ? rawCustomerId.toString() : null;
    if (Array.isArray(membership.members) && membership.members.length > 0) {
      const memberEntry = membership.members.find(
        (m) => m.customerId && m.customerId.toString() === custIdStr,
      );
      if (!memberEntry || !["active", "pending_payment"].includes(memberEntry.status)) {
        return null;
      }
      if (
        branchIdStr &&
        Array.isArray(memberEntry.permittedBranchIds) &&
        memberEntry.permittedBranchIds.length > 0 &&
        !memberEntry.permittedBranchIds.some((b) => b.toString() === branchIdStr)
      ) {
        return null;
      }
      if (
        memberEntry.benefits &&
        (memberEntry.benefits.serviceDiscountPercentage !== undefined ||
          memberEntry.benefits.productDiscountPercentage !== undefined)
      ) {
        return memberEntry.benefits;
      }
      return membership.planSnapshot?.benefits || null;
    }

    if (
      custIdStr &&
      membership.customerId &&
      membership.customerId.toString() !== custIdStr
    ) {
      return null;
    }

    return membership.planSnapshot?.benefits || null;
  }

  async resolveActiveMembershipsForCustomerWithBenefits(
    customerId,
    branchId,
    organizationId,
    session = null,
  ) {
    const resolvedCustomerId = customerId?._id ?? customerId;
    const resolvedBranchId = branchId?._id ?? branchId;
    const now = new Date();
    const andConditions = [
      {
        $or: [
          { customerId: resolvedCustomerId },
          { "members.customerId": resolvedCustomerId },
        ],
      },
    ];

    if (resolvedBranchId) {
      andConditions.push({
        $or: [
          { permittedBranchIds: { $exists: false } },
          { permittedBranchIds: { $size: 0 } },
          { permittedBranchIds: resolvedBranchId },
        ],
      });
    }

    const candidateQuery = {
      organizationId,
      $and: andConditions,
      status: { $in: ["active", "pending_payment"] },
      startDate: { $lte: now },
      endDate: { $gte: now },
      isDeleted: false,
    };

    let query = CustomerMembership.find(candidateQuery).sort({
      status: 1, // 'active' comes alphabetically before 'pending_payment'
      "planSnapshot.benefits.serviceDiscountPercentage": -1,
      createdAt: -1,
    });

    if (session) query = query.session(session);
    const memberships = await query;

    if (!memberships || memberships.length === 0) {
      return [];
    }

    const resolved = [];
    for (const m of memberships) {
      const benefits = this.getEffectiveMembershipBenefitsForCustomer(
        m,
        customerId,
        branchId,
      );
      if (benefits) {
        resolved.push({ membership: m, benefits });
      }
    }

    resolved.sort((a, b) => {
      const aActive = a.membership.status === "active" ? 0 : 1;
      const bActive = b.membership.status === "active" ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      const aPct = Number(a.benefits?.serviceDiscountPercentage || 0);
      const bPct = Number(b.benefits?.serviceDiscountPercentage || 0);
      if (aPct !== bPct) return bPct - aPct;
      const aTime = a.membership.createdAt ? new Date(a.membership.createdAt).getTime() : 0;
      const bTime = b.membership.createdAt ? new Date(b.membership.createdAt).getTime() : 0;
      return bTime - aTime;
    });

    return resolved;
  }

  async resolveMembershipForLine({
    explicitMembershipId,
    customerId,
    branchId,
    organizationId,
    serviceDoc = null,
    isCustom = false,
    itemType = "service",
    activeMembershipsWithBenefits = null,
    session = null,
  }) {
    if (explicitMembershipId === null) {
      return {
        optedOut: true,
        membership: null,
        benefits: null,
        discountPercentage: 0,
      };
    }

    const resolvedList =
      activeMembershipsWithBenefits ??
      (await this.resolveActiveMembershipsForCustomerWithBenefits(
        customerId,
        branchId,
        organizationId,
        session,
      ));

    const pctKey =
      itemType === "product"
        ? "productDiscountPercentage"
        : "serviceDiscountPercentage";

    const isEligibleForItem = (benefits) => {
      const pct = Number(benefits?.[pctKey] || 0);
      if (pct <= 0) return false;
      if (itemType === "product" || isCustom) return true;
      return isServiceEligibleForMembershipBenefits(serviceDoc, benefits);
    };

    if (explicitMembershipId && explicitMembershipId !== "auto") {
      const explicitIdStr = explicitMembershipId.toString();
      let matched = resolvedList.find(
        (entry) => entry.membership._id.toString() === explicitIdStr,
      );

      if (!matched) {
        let mQuery = CustomerMembership.findOne({
          _id: explicitIdStr,
          organizationId,
          isDeleted: false,
        });
        if (session) mQuery = mQuery.session(session);
        const doc = await mQuery;
        if (!doc) {
          throw new AppError(
            "Applied membership not found in this organization",
            404,
          );
        }
        if (!["active", "pending_payment"].includes(doc.status)) {
          throw new AppError(
            `Applied membership is not eligible (current status: '${doc.status}')`,
            400,
          );
        }
        const now = new Date();
        if (doc.endDate && new Date(doc.endDate) < now) {
          throw new AppError("Applied membership has expired", 400);
        }
        if (doc.startDate && new Date(doc.startDate) > now) {
          throw new AppError("Applied membership is not yet active", 400);
        }
        const benefits = this.getEffectiveMembershipBenefitsForCustomer(
          doc,
          customerId,
          branchId,
        );
        if (!benefits) {
          throw new AppError(
            "Applied membership does not belong to this customer or is not valid at this branch",
            403,
          );
        }
        matched = { membership: doc, benefits };
      }

      if (!isEligibleForItem(matched.benefits)) {
        throw new AppError(
          "Applied membership does not cover this service or product",
          400,
        );
      }

      return {
        optedOut: false,
        membership: matched.membership,
        benefits: matched.benefits,
        discountPercentage: Number(matched.benefits?.[pctKey] || 0),
      };
    }

    const bestMatch = resolvedList.find((entry) =>
      isEligibleForItem(entry.benefits),
    );
    if (!bestMatch) {
      return {
        optedOut: false,
        membership: null,
        benefits: null,
        discountPercentage: 0,
      };
    }

    return {
      optedOut: false,
      membership: bestMatch.membership,
      benefits: bestMatch.benefits,
      discountPercentage: Number(bestMatch.benefits?.[pctKey] || 0),
    };
  }

  async resolveActiveMembershipForCustomer(
    customerId,
    branchId,
    organizationId,
    session = null,
  ) {
    const resolvedList = await this.resolveActiveMembershipsForCustomerWithBenefits(
      customerId,
      branchId,
      organizationId,
      session,
    );
    if (resolvedList.length === 0) return null;
    const top = resolvedList[0];
    if (top.benefits && top.membership.planSnapshot) {
      top.membership.planSnapshot.benefits = top.benefits;
    }
    return top.membership;
  }

  /**
   * 10. VALIDATE BENEFICIARIES BEFORE PURCHASE
   */
  async validateBeneficiaries(
    planId,
    payerCustomerId,
    beneficiaryCustomerIds = [],
    organizationId,
    branchId,
  ) {
    const plan = await MembershipPlan.findOne({
      _id: planId,
      organizationId,
      isActive: true,
      isDeleted: false,
    });
    if (!plan) {
      throw new AppError("Active membership plan not found", 404);
    }

    if (
      branchId &&
      Array.isArray(plan.permittedBranchIds) &&
      plan.permittedBranchIds.length > 0
    ) {
      const isPermitted = plan.permittedBranchIds.some(
        (b) => b.toString() === branchId.toString(),
      );
      if (!isPermitted) {
        throw new AppError(
          `Membership plan '${plan.name}' is not permitted at branch '${branchId}'`,
          403,
        );
      }
    }

    // Validate payer exists in organization
    const payer = await Customer.findOne({
      _id: payerCustomerId,
      organizationId,
      isDeleted: false,
    });
    if (!payer) {
      throw new AppError("Payer customer not found in organization", 404);
    }

    // Default to payer if no beneficiaries provided
    const targetBeneficiaryIds =
      Array.isArray(beneficiaryCustomerIds) && beneficiaryCustomerIds.length > 0
        ? beneficiaryCustomerIds
        : [payerCustomerId];

    // Check duplicate beneficiaries in single purchase
    const uniqueIds = Array.from(
      new Set(targetBeneficiaryIds.map((id) => id.toString())),
    );
    if (uniqueIds.length !== targetBeneficiaryIds.length) {
      throw new AppError(
        "Duplicate beneficiaries detected in membership purchase",
        400,
      );
    }

    // Check max beneficiaries configured on plan
    const maxBeneficiaries = plan.maxBeneficiaries || 1;
    if (uniqueIds.length > maxBeneficiaries) {
      throw new AppError(
        `Plan '${plan.name}' allows at most ${maxBeneficiaries} beneficiaries, but ${uniqueIds.length} were provided`,
        400,
      );
    }

    // Validate all beneficiaries exist in authenticated organization
    const beneficiaries = await Customer.find({
      _id: { $in: uniqueIds },
      organizationId,
      isDeleted: false,
    });

    if (beneficiaries.length !== uniqueIds.length) {
      throw new AppError(
        "One or more beneficiaries not found in organization",
        404,
      );
    }

    return {
      plan,
      payer,
      beneficiaries,
      targetBeneficiaryIds: uniqueIds,
    };
  }

  /**
   * 10. ADD BENEFICIARY TO EXISTING MEMBERSHIP PURCHASE
   * Transactionally adds a new beneficiary member to an existing membership purchase group,
   * provided current active/enrolled beneficiaries have not reached plan maxBeneficiaries.
   */
  async addBeneficiaryToMembership(
    existingMembershipId,
    { customerId, benefitsOverride },
    organizationId,
    userId,
  ) {
    const saleResult = await runInTransaction(async (session) => {
      // 1. Load reference membership
      const referenceMembership = await CustomerMembership.findOne({
        _id: existingMembershipId,
        organizationId,
        isDeleted: false,
      }).session(session);

      if (!referenceMembership) {
        throw new AppError("Reference customer membership not found", 404);
      }

      if (["cancelled", "expired"].includes(referenceMembership.status)) {
        throw new AppError(
          `Cannot add members to a membership with status '${referenceMembership.status}'`,
          400,
        );
      }

      // 2. Build embedded members array from existing members (or root doc if legacy)
      const existingMembers =
        Array.isArray(referenceMembership.members) &&
        referenceMembership.members.length > 0
          ? referenceMembership.members
          : [
              {
                customerId: referenceMembership.customerId,
                status: referenceMembership.status,
                isPrimary: true,
                permittedBranchIds:
                  referenceMembership.permittedBranchIds || [],
                benefits: referenceMembership.planSnapshot?.benefits,
                notes: referenceMembership.notes || "",
              },
            ];

      const activeMembers = existingMembers.filter((m) =>
        ["active", "pending_payment", "suspended"].includes(m.status),
      );

      // 3. Resolve max capacity from planSnapshot or original plan
      let maxCapacity = referenceMembership.planSnapshot?.maxBeneficiaries;
      if (!maxCapacity) {
        const originalPlan = await MembershipPlan.findById(
          referenceMembership.membershipPlanId,
        ).session(session);
        maxCapacity = originalPlan?.maxBeneficiaries || 1;
      }

      // Check capacity
      if (activeMembers.length >= maxCapacity) {
        throw new AppError(
          `Membership capacity reached (${activeMembers.length} of ${maxCapacity} members). Cannot add more beneficiaries.`,
          400,
        );
      }

      // 4. Validate candidate customer exists in organization
      const candidateCustomer = await Customer.findOne({
        _id: customerId,
        organizationId,
        isDeleted: false,
      }).session(session);

      if (!candidateCustomer) {
        throw new AppError("Customer to add not found in organization", 404);
      }

      // 5. Prevent duplicate customer within the same membership
      const alreadyEnrolled = activeMembers.some(
        (m) => m.customerId.toString() === customerId.toString(),
      );
      if (alreadyEnrolled) {
        throw new AppError(
          "Customer is already an enrolled beneficiary of this membership",
          400,
        );
      }

      const effectiveBenefits = benefitsOverride
        ? {
            ...referenceMembership.planSnapshot.benefits,
            ...benefitsOverride,
          }
        : referenceMembership.planSnapshot.benefits;

      const newMemberEntry = {
        customerId: candidateCustomer._id,
        status: referenceMembership.status,
        isPrimary: false,
        permittedBranchIds: referenceMembership.permittedBranchIds || [],
        benefits: effectiveBenefits,
        notes: `Beneficiary added by user #${userId}`,
      };

      if (
        !Array.isArray(referenceMembership.members) ||
        referenceMembership.members.length === 0
      ) {
        referenceMembership.members = [...existingMembers, newMemberEntry];
      } else {
        referenceMembership.members.push(newMemberEntry);
      }

      await referenceMembership.save({ session });
      await this.syncUnbilledAppointmentsForCustomer(
        candidateCustomer._id,
        organizationId,
        { session },
      );
      return referenceMembership;
    });
  }

  /**
   * 11. GET MEMBERSHIP PURCHASE GROUP
   * Returns all beneficiary customer memberships belonging to the same purchase group,
   * along with capacity metadata.
   */
  async getMembershipPurchaseGroup(membershipId, organizationId) {
    const target = await CustomerMembership.findOne({
      _id: membershipId,
      organizationId,
      isDeleted: false,
    })
      .populate("customerId", "name phone email")
      .populate("payerCustomerId", "name phone email")
      .populate("members.customerId", "name phone email")
      .populate("planSnapshot.benefits.eligibleServiceIds", "name")
      .populate("planSnapshot.benefits.eligibleServiceCategoryIds", "name")
      .populate("planSnapshot.benefits.excludedServiceIds", "name")
      .populate("planSnapshot.benefits.excludedServiceCategoryIds", "name")
      .populate("members.benefits.eligibleServiceIds", "name")
      .populate("members.benefits.eligibleServiceCategoryIds", "name")
      .populate("members.benefits.excludedServiceIds", "name")
      .populate("members.benefits.excludedServiceCategoryIds", "name");

    if (!target) {
      throw new AppError("Customer membership not found", 404);
    }

    const purchaseId = target.membershipPurchaseId;
    let allMembers = [];

    if (Array.isArray(target.members) && target.members.length > 0) {
      allMembers = target.members.map((m) => ({
        _id: m._id || target._id,
        id: (m._id || target._id).toString(),
        customerId: m.customerId,
        payerCustomerId: target.payerCustomerId,
        membershipPurchaseId: purchaseId,
        membershipPlanId: target.membershipPlanId,
        attribution: target.attribution,
        membershipCode: target.membershipCode,
        status: m.status || target.status,
        isPrimary: m.isPrimary,
        startDate: target.startDate,
        endDate: target.endDate,
        permittedBranchIds: m.permittedBranchIds?.length
          ? m.permittedBranchIds
          : target.permittedBranchIds,
        invoiceId: target.invoiceId,
        notes: m.notes || target.notes,
        planSnapshot: {
          ...target.planSnapshot,
          benefits: m.benefits || target.planSnapshot?.benefits,
        },
      }));
    } else {
      allMembers = await CustomerMembership.find({
        organizationId,
        membershipPurchaseId: purchaseId,
        isDeleted: false,
      })
        .populate("customerId", "name phone email")
        .populate("payerCustomerId", "name phone email")
        .populate("members.customerId", "name phone email")
        .populate("planSnapshot.benefits.eligibleServiceIds", "name")
        .populate("planSnapshot.benefits.eligibleServiceCategoryIds", "name")
        .populate("planSnapshot.benefits.excludedServiceIds", "name")
        .populate("planSnapshot.benefits.excludedServiceCategoryIds", "name")
        .sort({ createdAt: 1 });
    }

    const activeOrEnrolled = allMembers.filter((m) =>
      ["active", "pending_payment", "suspended"].includes(m.status),
    );

    let maxCapacity = target.planSnapshot?.maxBeneficiaries;
    if (!maxCapacity) {
      const originalPlan = await MembershipPlan.findById(
        target.membershipPlanId,
      );
      maxCapacity = originalPlan?.maxBeneficiaries || 1;
    }

    return {
      membershipPurchaseId: purchaseId,
      referenceMembershipId: target._id,
      membershipPlanId: target.membershipPlanId,
      planName: target.planSnapshot?.name,
      tier: target.planSnapshot?.tier,
      maxBeneficiaries: maxCapacity,
      enrolledCount: activeOrEnrolled.length,
      availableSlots: Math.max(0, maxCapacity - activeOrEnrolled.length),
      isCapacityReached: activeOrEnrolled.length >= maxCapacity,
      members: allMembers,
    };
  }

  /**
   * 12. SELL MEMBERSHIP (Direct / Standalone Customer Enrollment)
   * Immediately creates persistent CustomerMembership documents for all beneficiaries
   * in "pending_payment" (or "active" if price is 0), generates an optional unified invoice
   * without navigating away, and returns purchase group & created membership records.
   */
  async sellMembership(data, organizationId, branchId, userId) {
    const {
      planId: rawPlanId,
      membershipPlanId: rawMembershipPlanId,
      payerCustomerId,
      beneficiaryCustomerIds = [],
      beneficiaries: beneficiaryOverrides = [],
      branchId: invoiceBranchId = null,
      soldByStaffId,
      notes = "",
      billImmediately = false,
      customPlan,
    } = data;

    const targetPlanId = rawPlanId || rawMembershipPlanId;
    const effectiveBranchId = branchId || invoiceBranchId;

    const saleResult = await runInTransaction(async (session) => {
      // 1. Resolve or create plan
      let plan = null;
      if (customPlan) {
        // Create custom membership plan within transaction
        const validityDur =
          customPlan.validityDuration || customPlan.validityMonths || 12;
        const newPlan = new MembershipPlan({
          organizationId,
          name: customPlan.name,
          code: customPlan.code ? customPlan.code.toUpperCase() : null,
          tier: customPlan.tier || "Custom",
          description: customPlan.description || "",
          price: Number(customPlan.price),
          validityDuration: validityDur,
          validityUnit: "months",
          validityMonths: validityDur,
          maxBeneficiaries: customPlan.maxBeneficiaries || 1,
          benefits: {
            serviceDiscountPercentage:
              customPlan.benefits?.serviceDiscountPercentage || 0,
            productDiscountPercentage:
              customPlan.benefits?.productDiscountPercentage || 0,
            complimentaryPerks: customPlan.benefits?.complimentaryPerks || [],
            eligibleServiceCategoryIds:
              customPlan.benefits?.eligibleServiceCategoryIds || [],
            eligibleServiceIds: customPlan.benefits?.eligibleServiceIds || [],
            excludedServiceCategoryIds:
              customPlan.benefits?.excludedServiceCategoryIds || [],
            excludedServiceIds: customPlan.benefits?.excludedServiceIds || [],
          },
          permittedBranchIds:
            customPlan.permittedBranchIds ||
            (effectiveBranchId ? [effectiveBranchId] : []),
          isCustom: true,
          isActive: true,
          createdBy: userId,
          updatedBy: userId,
        });

        await newPlan.save({ session });
        plan = newPlan;
      } else {
        if (!targetPlanId) {
          throw new AppError("Membership planId is required", 400);
        }
        plan = await MembershipPlan.findOne({
          _id: targetPlanId,
          organizationId,
          isActive: true,
          isDeleted: false,
        }).session(session);

        if (!plan) {
          throw new AppError(
            "Active membership plan not found in organization",
            404,
          );
        }
      }

      // 2. Validate selling branch permissions
      if (
        effectiveBranchId &&
        Array.isArray(plan.permittedBranchIds) &&
        plan.permittedBranchIds.length > 0
      ) {
        const isPermitted = plan.permittedBranchIds.some(
          (b) => b.toString() === effectiveBranchId.toString(),
        );
        if (!isPermitted) {
          throw new AppError(
            `Membership plan '${plan.name}' is not permitted at branch '${effectiveBranchId}'`,
            403,
          );
        }
      }

      // 3. Validate payer customer
      if (!payerCustomerId) {
        throw new AppError("Payer customer is required", 400);
      }
      const payer = await Customer.findOne({
        _id: payerCustomerId,
        organizationId,
        isDeleted: false,
      }).session(session);

      if (!payer) {
        throw new AppError("Payer customer not found in organization", 404);
      }
      if (payer.status && payer.status !== "active") {
        throw new AppError(
          `Cannot sell membership to customer with status '${payer.status}'`,
          400,
        );
      }

      // 4. Resolve and validate beneficiaries
      let targetBeneficiaryIds =
        Array.isArray(beneficiaryCustomerIds) &&
        beneficiaryCustomerIds.length > 0
          ? beneficiaryCustomerIds
          : Array.isArray(beneficiaryOverrides) &&
              beneficiaryOverrides.length > 0
            ? beneficiaryOverrides.map((b) => b.customerId?._id || b.customerId)
            : [payerCustomerId];

      const uniqueBeneficiaryIds = Array.from(
        new Set(targetBeneficiaryIds.map((id) => (id?._id || id).toString())),
      );

      if (uniqueBeneficiaryIds.length !== targetBeneficiaryIds.length) {
        throw new AppError(
          "Duplicate beneficiaries detected in membership sale",
          400,
        );
      }

      // If both beneficiaryCustomerIds and beneficiaries array are provided, verify they contain exactly the same IDs
      if (
        Array.isArray(beneficiaryCustomerIds) &&
        beneficiaryCustomerIds.length > 0 &&
        Array.isArray(beneficiaryOverrides) &&
        beneficiaryOverrides.length > 0
      ) {
        const overrideIds = beneficiaryOverrides.map((b) =>
          (b.customerId?._id || b.customerId).toString(),
        );
        const hasMismatch =
          uniqueBeneficiaryIds.length !== overrideIds.length ||
          !overrideIds.every((id) => uniqueBeneficiaryIds.includes(id));
        if (hasMismatch) {
          throw new AppError(
            "Mismatched beneficiary lists: beneficiaryCustomerIds and beneficiaries rosters must contain identical customers",
            400,
          );
        }
      }

      const maxBeneficiaries = plan.maxBeneficiaries || 1;
      if (uniqueBeneficiaryIds.length > maxBeneficiaries) {
        throw new AppError(
          `Plan '${plan.name}' allows at most ${maxBeneficiaries} beneficiaries, but ${uniqueBeneficiaryIds.length} were selected`,
          400,
        );
      }

      // Verify all beneficiaries exist in organization and are active
      const beneficiaries = await Customer.find({
        _id: { $in: uniqueBeneficiaryIds },
        organizationId,
        isDeleted: false,
      }).session(session);

      if (beneficiaries.length !== uniqueBeneficiaryIds.length) {
        throw new AppError(
          "One or more beneficiaries not found in organization",
          404,
        );
      }
      for (const b of beneficiaries) {
        if (b.status && b.status !== "active") {
          throw new AppError(
            `Cannot enroll beneficiary '${b.name}' with status '${b.status}'`,
            400,
          );
        }
      }

      // 5. Staff attribution
      const soldBy = await resolveStaffAttribution(
        soldByStaffId,
        organizationId,
        effectiveBranchId,
      );

      // 6. Dates and Membership Code Generation
      const startDate = new Date();
      const endDate = new Date(startDate);
      endDate.setMonth(endDate.getMonth() + (plan.validityMonths || 12));

      const sequenceKey = `MEM_${organizationId.toString()}`;
      const seq = await Sequence.findOneAndUpdate(
        { key: sequenceKey },
        { $inc: { seq: 1 } },
        { returnDocument: 'after', upsert: true, session },
      );
      const today = new Date();
      const yyyy = today.getFullYear();
      const mm = String(today.getMonth() + 1).padStart(2, "0");
      const dd = String(today.getDate()).padStart(2, "0");
      const num = String(seq.seq).padStart(4, "0");
      const baseMembershipCode = `MEM-${yyyy}${mm}${dd}-${num}`;

      // Status policy:
      // If plan has a price > 0, status starts as "pending_payment"
      // If price is 0, status is immediately "active"
      const initialStatus =
        Number(plan.price) > 0 ? "pending_payment" : "active";
      const membershipPurchaseId = new mongoose.Types.ObjectId();
      const membersPayload = uniqueBeneficiaryIds.map((bId, i) => {
        const overrideConfig = Array.isArray(beneficiaryOverrides)
          ? beneficiaryOverrides.find(
              (o) =>
                (o.customerId?._id || o.customerId)?.toString() ===
                bId.toString(),
            )
          : null;
        return {
          customerId: bId,
          status: initialStatus,
          isPrimary: bId.toString() === payer._id.toString() || i === 0,
          permittedBranchIds: plan.permittedBranchIds || [],
          benefits: overrideConfig?.benefits || plan.benefits,
          notes: notes || "",
        };
      });

      const newMembership = new CustomerMembership({
        organizationId,
        customerId: uniqueBeneficiaryIds[0],
        payerCustomerId: payer._id,
        membershipPurchaseId,
        membershipPlanId: plan._id,
        attribution: { soldBy },
        membershipCode: baseMembershipCode,
        planSnapshot: {
          name: plan.name,
          tier: plan.tier || "Standard",
          price: Number(plan.price),
          validityMonths: plan.validityMonths || 12,
          maxBeneficiaries: maxBeneficiaries,
          benefits: plan.benefits,
        },
        status: initialStatus,
        startDate,
        endDate,
        permittedBranchIds: plan.permittedBranchIds || [],
        members: membersPayload,
        notes:
          notes || `Membership sold for ${plan.name} (${baseMembershipCode})`,
      });

      await newMembership.save({ session });
      for (const bId of uniqueBeneficiaryIds) {
        await this.syncUnbilledAppointmentsForCustomer(bId, organizationId, {
          session,
        });
      }
      const createdMemberships = [newMembership];

      // 7. Generate unified invoice if billImmediately is requested (or if branch context is available)
      let invoice = null;
      if (billImmediately && effectiveBranchId) {
        const { billingService } =
          await import("../billing/billing.service.js");
        invoice = await billingService.createUnifiedInvoice(
          {
            customerId: payer._id,
            branchId: effectiveBranchId,
            membershipLines: [
              {
                membershipPlanId: plan._id,
                unitPrice: Number(plan.price),
                payerCustomerId: payer._id,
                beneficiaryCustomerIds: uniqueBeneficiaryIds,
                beneficiaries: beneficiaryOverrides,
                soldByStaffId: soldBy?.staffId,
                customerMembershipId: createdMemberships[0]._id,
                customerMembershipIds: createdMemberships.map((m) => m._id),
              },
            ],
            notes: notes || `Membership sale for plan ${plan.name}`,
          },
          organizationId,
          userId,
          session,
        );

        for (const cm of createdMemberships) {
          cm.invoiceId = invoice._id;
          await cm.save({ session });
        }
      }

      // 8. Audit Log
      await AuditLog.create(
        [
          {
            organizationId,
            branchId: effectiveBranchId || null,
            actorId: userId,
            action: AUDIT_ACTIONS.MEMBERSHIP_CREATED,
            entityType: "CustomerMembership",
            entityId: createdMemberships[0]._id,
            description: `Membership sold for plan '${plan.name}' to payer '${payer.name}' with ${createdMemberships.length} beneficiary record(s) (Status: ${initialStatus})`,
            metadata: {
              membershipPurchaseId,
              membershipPlanId: plan._id,
              planName: plan.name,
              payerCustomerId: payer._id,
              beneficiaryCustomerIds: uniqueBeneficiaryIds,
              initialStatus,
              invoiceId: invoice?._id || null,
            },
          },
        ],
        { session },
      );

      if (initialStatus === "active") {
        await createOutboxEvent(
          {
            organizationId,
            branchId: branchId || null,
            eventType: "membership.activated",
            idempotencyKey: `membership-activated:${membershipPurchaseId}`,
            payload: {
              membershipPurchaseId,
              membershipPlanId: String(plan._id),
              planName: plan.name,
              payerCustomerId: String(payer._id),
              customerName: payer.name || "",
            },
          },
          { session },
        );
      }

      return {
        success: true,
        membershipPurchaseId,
        membershipPlanId: plan._id,
        planName: plan.name,
        payerCustomerId: payer._id,
        status: initialStatus,
        customerMemberships: createdMemberships,
        customerMembership: createdMemberships[0],
        invoice: invoice
          ? {
              id: invoice._id.toString(),
              invoiceNumber: invoice.invoiceNumber,
              paymentStatus: invoice.paymentStatus,
              payableAmount: invoice.payableAmount,
              amountPaid: invoice.amountPaid,
            }
          : null,
      };
    });

    return saleResult;
  }

  /**
   * 11. GET MEMBERSHIP USAGE HISTORY
   * Queries authoritative invoice line items where appliedCustomerMembershipId matches the membership.
   */
  async getMembershipUsageHistory(membershipId, organizationId, options = {}) {
    const { page = 1, limit = 20 } = options;
    const skip =
      (Math.max(1, parseInt(page, 10)) - 1) * Math.max(1, parseInt(limit, 10));
    const take = Math.min(100, Math.max(1, parseInt(limit, 10)));

    // Verify membership belongs to this organization
    const membership = await CustomerMembership.findOne({
      _id: membershipId,
      organizationId,
      isDeleted: false,
    })
      .populate("customerId", "name phone email")
      .populate("payerCustomerId", "name phone email")
      .populate("membershipPlanId", "name tier");

    if (!membership) {
      throw new AppError("Customer membership not found", 404);
    }

    // Query invoices where at least one line item used this membership discount
    const query = {
      organizationId,
      status: { $nin: ["draft", "cancelled"] }, // Only authoritative recorded/settled invoices
      "lines.appliedCustomerMembershipId": membership._id,
      isDeleted: false,
    };

    const totalInvoices = await Invoice.countDocuments(query);
    const invoices = await Invoice.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(take)
      .populate("branchId", "name code")
      .populate("customerId", "name phone")
      .populate("lines.serviceId", "name duration")
      .populate("lines.productId", "name sku")
      .select(
        "invoiceNumber status paymentStatus branchId customerId createdAt lines payableAmount amountPaid",
      );

    // Extract individual line benefit applications
    const usageRecords = [];
    for (const inv of invoices) {
      for (const line of inv.lines || []) {
        if (
          line.appliedCustomerMembershipId &&
          line.appliedCustomerMembershipId.toString() ===
            membership._id.toString()
        ) {
          usageRecords.push({
            id: line._id
              ? line._id.toString()
              : `${inv._id.toString()}_${usageRecords.length}`,
            invoiceId: inv._id.toString(),
            invoiceNumber: inv.invoiceNumber,
            invoiceStatus: inv.status,
            paymentStatus: inv.paymentStatus,
            usedAt: inv.createdAt,
            branch: inv.branchId
              ? {
                  id: inv.branchId._id.toString(),
                  name: inv.branchId.name,
                  code: inv.branchId.code,
                }
              : null,
            customer: inv.customerId
              ? {
                  id: inv.customerId._id.toString(),
                  name: inv.customerId.name,
                  phone: inv.customerId.phone,
                }
              : null,
            itemType: line.lineType,
            itemId: line.serviceId?._id || line.productId?._id || null,
            itemName:
              line.nameSnapshot ||
              line.serviceId?.name ||
              line.productId?.name ||
              "Item",
            quantity: line.quantity,
            unitPrice: line.unitPrice,
            subtotal: line.subtotal ?? line.lineTotal ?? 0,
            benefitType: "membership_discount",
            membershipDiscountAmount: line.membershipDiscountAmount || 0,
            finalPrice: line.customerPayable ?? line.finalPrice ?? 0,
          });
        }
      }
    }

    return {
      membership: {
        id: membership._id.toString(),
        membershipCode: membership.membershipCode,
        status: membership.status,
        planName:
          membership.planSnapshot?.name || membership.membershipPlanId?.name,
        tier:
          membership.planSnapshot?.tier || membership.membershipPlanId?.tier,
        beneficiary: membership.customerId,
        payer: membership.payerCustomerId,
      },
      pagination: {
        total: totalInvoices,
        page: parseInt(page, 10),
        limit: take,
        pages: Math.ceil(totalInvoices / take),
      },
      usage: usageRecords,
    };
  }

  /**
   * 12. TRIGGER / DISPATCH EXPIRY & RENEWAL REMINDER
   * Validates eligibility, guards against duplicates, and records delivery or provider status.
   */
  async triggerRenewalReminder(membershipId, organizationId, options = {}) {
    const { channel = "sms", force = false } = options;

    const membership = await CustomerMembership.findOne({
      _id: membershipId,
      organizationId,
      isDeleted: false,
    })
      .populate("customerId", "name phone email")
      .populate("payerCustomerId", "name phone email");

    if (!membership) {
      throw new AppError("Customer membership not found", 404);
    }

    // Reminders are only eligible for active or pending_payment memberships
    if (!["active", "pending_payment"].includes(membership.status)) {
      throw new AppError(
        `Cannot send renewal reminder for membership with status '${membership.status}'`,
        400,
      );
    }

    // Check duplicate reminder prevention
    if (membership.renewalReminder?.status === "sent" && !force) {
      return {
        success: true,
        skipped: true,
        reason: "Renewal reminder already sent",
        reminder: membership.renewalReminder,
      };
    }

    const recipient = membership.customerId || membership.payerCustomerId;
    if (!recipient || (!recipient.phone && !recipient.email)) {
      await CustomerMembership.updateOne(
        { _id: membership._id },
        {
          $set: {
            "renewalReminder.status": "failed",
            "renewalReminder.failedAt": new Date(),
            "renewalReminder.failureReason":
              "Recipient contact information (phone/email) is missing",
            "renewalReminder.channel": channel,
          },
        },
      );
      throw new AppError(
        "Recipient has no phone or email configured for reminders",
        400,
      );
    }

    const planName = membership.planSnapshot?.name || "Membership";
    const expiryDateStr = new Date(membership.endDate).toLocaleDateString(
      "en-IN",
      {
        day: "2-digit",
        month: "short",
        year: "numeric",
      },
    );

    const message = `Dear ${recipient.name || "Customer"}, your ${planName} membership (${membership.membershipCode}) expires on ${expiryDateStr}. Renew today to continue enjoying exclusive member benefits!`;

    try {
      const { resolveAndRenderNotificationTemplate } = await import(
        "../notifications/notificationTemplate.service.js"
      );

      const templateVariables = {
        customerName: recipient.name || "Customer",
        planName,
        membershipCode: membership.membershipCode || "",
        expiryDate: expiryDateStr,
      };

      let dispatchResult = null;
      const sentChannels = [];

      if ((channel === "sms" || channel === "both") && recipient.phone) {
        const { SmsService } = await import("../notifications/sms.service.js");
        const smsService = new SmsService();
        const renderedSms = await resolveAndRenderNotificationTemplate({
          organizationId,
          eventType: "membership.renewal_reminder",
          channel: "sms",
          variables: templateVariables,
        });
        dispatchResult = await smsService.sendSms({
          phone: recipient.phone,
          message: renderedSms.body || message,
        });
        sentChannels.push("sms");
      }

      if ((channel === "email" || channel === "both") && recipient.email) {
        const { EmailService } = await import("../notifications/email.service.js");
        const emailService = new EmailService();
        const renderedEmail = await resolveAndRenderNotificationTemplate({
          organizationId,
          eventType: "membership.renewal_reminder",
          channel: "email",
          variables: templateVariables,
        });
        const emailResult = await emailService.sendMail({
          to: recipient.email,
          subject:
            renderedEmail.subject ||
            `Membership Renewal Reminder — ${planName}`,
          text: message,
          html: renderedEmail.body || `<p>${message}</p>`,
        });
        if (!dispatchResult) {
          dispatchResult = emailResult;
        }
        sentChannels.push("email");
      }

      if (sentChannels.length === 0) {
        throw new AppError(
          `Recipient has no contact info for requested channel '${channel}'`,
          400,
        );
      }

      const effectiveChannel =
        sentChannels.length === 2 ? "both" : sentChannels[0];

      await CustomerMembership.updateOne(
        { _id: membership._id },
        {
          $set: {
            "renewalReminder.status": "sent",
            "renewalReminder.sentAt": new Date(),
            "renewalReminder.failedAt": null,
            "renewalReminder.failureReason": null,
            "renewalReminder.channel": effectiveChannel,
          },
        },
      );

      return {
        success: true,
        channel: effectiveChannel,
        sentTo: [
          sentChannels.includes("sms") ? recipient.phone : null,
          sentChannels.includes("email") ? recipient.email : null,
        ]
          .filter(Boolean)
          .join(", "),
        expiryDate: membership.endDate,
        deliveryOutcome: dispatchResult?.devMode
          ? "simulated_dev_mode"
          : "dispatched",
      };
    } catch (err) {
      await CustomerMembership.updateOne(
        { _id: membership._id },
        {
          $set: {
            "renewalReminder.status": "failed",
            "renewalReminder.failedAt": new Date(),
            "renewalReminder.failureReason":
              err.message || "Failed to dispatch reminder",
            "renewalReminder.channel": channel,
          },
        },
      );
      throw new AppError(
        `Failed to send renewal reminder: ${err.message}`,
        500,
      );
    }
  }
}

export const membershipService = new MembershipService();
