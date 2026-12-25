import crypto from "node:crypto";
import mongoose from "mongoose";
import { DayClosure } from "../../models/finance/dayClosure.model.js";
import { CashRegisterMovement } from "../../models/finance/cashRegisterMovement.model.js";
import { Payment } from "../../models/billing/payment.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { Expense } from "../../models/expenses/expense.model.js";
import { PettyCashTransaction } from "../../models/expenses/pettyCash.model.js";
import { PayrollRecord } from "../../models/payroll/payrollRecord.model.js";
import { PayrollPayment } from "../../models/payroll/payrollPayment.model.js";
import { SupplierInvoice } from "../../models/procurement/supplierInvoice.model.js";
import { SupplierPayment } from "../../models/procurement/supplierPayment.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { User } from "../../models/users/user.model.js";
import { StockMovement } from "../../models/inventory/stockMovement.model.js";
import { AppError } from "../../utils/errors.js";
import { runInTransaction } from "../../utils/transaction.js";
import { hasUserPermission } from "../../middleware/rbac.js";
import { AuditLogService } from "../audit/auditLog.service.js";
import { AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";
import { emitFinanceDayClosureOutboxEvent } from "./financeNotificationOutbox.service.js";

export class FinanceService {
  static _normalizeTimezone(timezone = "Asia/Kolkata") {
    const candidate = timezone || "Asia/Kolkata";
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(new Date());
      return candidate;
    } catch {
      return "Asia/Kolkata";
    }
  }

  static _sha256(payload) {
    return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  }

  /**
   * Format a JS Date into "YYYY-MM-DD" in the branch's IANA timezone.
   */
  static formatDateInTimezone(dateInput, timezone = "Asia/Kolkata") {
    const tz = FinanceService._normalizeTimezone(timezone);
    const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
  }

  /**
   * Convert a wall-clock timestamp in an IANA timezone to UTC Date using two-pass offset convergence.
   */
  static _zonedWallTimeToUtc(year, month, day, hour, minute, second, ms, timezone) {
    const tz = FinanceService._normalizeTimezone(timezone);
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });

    const getOffsetMs = (utcMs) => {
      const parts = dtf.formatToParts(new Date(utcMs));
      const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
      const h = Number(map.hour) === 24 ? 0 : Number(map.hour);
      const asUtc = Date.UTC(
        Number(map.year),
        Number(map.month) - 1,
        Number(map.day),
        h,
        Number(map.minute),
        Number(map.second),
        0
      );
      const roundedInput = Math.floor(utcMs / 1000) * 1000;
      return asUtc - roundedInput;
    };

    const wallUtcGuess = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    const pass1 = wallUtcGuess - getOffsetMs(wallUtcGuess);
    const pass2 = wallUtcGuess - getOffsetMs(pass1);
    return new Date(pass2);
  }

  /**
   * Helper to derive local IANA timezone day start and end in UTC for a branch.
   */
  static getBranchDayBounds(businessDateStr, timezone = "Asia/Kolkata") {
    const tz = FinanceService._normalizeTimezone(timezone);
    const [year, month, day] = businessDateStr.split("-").map(Number);

    return {
      startUtc: FinanceService._zonedWallTimeToUtc(year, month, day, 0, 0, 0, 0, tz),
      endUtc: FinanceService._zonedWallTimeToUtc(year, month, day, 23, 59, 59, 999, tz),
    };
  }

  /**
   * Closed-day cash mutation guard for billing and refund workflows.
   * Rejects cash payment, void, or refund mutations when the target business date is submitted or approved.
   */
  static async assertCashBusinessDateUnlocked({
    organizationId,
    branchId,
    eventDate = new Date(),
    session = null,
  }) {
    if (!organizationId || !branchId) return;

    const branchQuery = Branch.findById(branchId).select("timezone").lean();
    if (session) branchQuery.session(session);
    const branch = await branchQuery;
    const timezone = branch?.timezone || "Asia/Kolkata";
    const businessDate = FinanceService.formatDateInTimezone(eventDate, timezone);

    const closureQuery = DayClosure.findOne({
      organizationId,
      branchId,
      businessDate,
    })
      .select("status businessDate")
      .lean();
    if (session) closureQuery.session(session);
    const closure = await closureQuery;

    if (closure && (closure.status === "submitted" || closure.status === "approved")) {
      throw new AppError(
        `Main Cash Register for ${businessDate} is locked (status: ${closure.status}). A manager must return or reopen the closure before recording or voiding cash transactions for this date.`,
        409
      );
    }
  }

  /**
   * Aggregate completed Payment inflows and refunds in integer paise for a branch day.
   */
  static async _aggregatePaymentTotalsPaise({
    organizationId,
    branchId,
    startUtc,
    endUtc,
    session = null,
  }) {
    const match = {
      organizationId: new mongoose.Types.ObjectId(organizationId),
      branchId: new mongoose.Types.ObjectId(branchId),
      status: "completed",
      isDeleted: false,
      paymentDate: { $gte: startUtc, $lte: endUtc },
    };

    const agg = Payment.aggregate([
      { $match: match },
      {
        $group: {
          _id: { method: "$method", type: "$type" },
          totalPaise: {
            $sum: { $round: [{ $multiply: [{ $abs: "$amount" }, 100] }, 0] },
          },
          count: { $sum: 1 },
        },
      },
    ]);
    if (session) agg.session(session);
    const aggregated = await agg;

    let cashSalesPaise = 0;
    let cashRefundsPaise = 0;
    let cashPaymentCount = 0;
    let cashRefundCount = 0;
    const tendersPaise = { cash: 0, card: 0, upi: 0, other: 0 };
    let totalCollectedPaise = 0;
    let totalRefundedPaise = 0;

    for (const row of aggregated) {
      const method = row._id.method;
      const type = row._id.type;
      const paise = row.totalPaise;

      if (type === "payment") {
        totalCollectedPaise += paise;
        if (method === "cash") {
          tendersPaise.cash += paise;
          cashSalesPaise += paise;
          cashPaymentCount += row.count;
        } else if (method === "card") tendersPaise.card += paise;
        else if (method === "upi") tendersPaise.upi += paise;
        else tendersPaise.other += paise;
      } else if (type === "refund") {
        totalRefundedPaise += paise;
        if (method === "cash") {
          tendersPaise.cash -= paise;
          cashRefundsPaise += paise;
          cashRefundCount += row.count;
        } else if (method === "card") tendersPaise.card -= paise;
        else if (method === "upi") tendersPaise.upi -= paise;
        else tendersPaise.other -= paise;
      }
    }

    return {
      tendersPaise,
      cashSalesPaise,
      cashRefundsPaise,
      cashPaymentCount,
      cashRefundCount,
      totalCollectedPaise,
      totalRefundedPaise,
      netExpectedPaise: totalCollectedPaise - totalRefundedPaise,
    };
  }

  /**
   * Aggregate recorded CashRegisterMovement outflows in integer paise for a branch day.
   */
  static async _aggregateCashMovementsOutPaise({
    organizationId,
    branchId,
    businessDate,
    session = null,
  }) {
    const agg = CashRegisterMovement.aggregate([
      {
        $match: {
          organizationId: new mongoose.Types.ObjectId(organizationId),
          branchId: new mongoose.Types.ObjectId(branchId),
          businessDate,
        },
      },
      {
        $group: {
          _id: null,
          totalOutPaise: { $sum: "$amountPaise" },
          count: { $sum: 1 },
        },
      },
    ]);
    if (session) agg.session(session);
    const rows = await agg;
    return {
      cashMovementsOutPaise: rows[0]?.totalOutPaise || 0,
      movementsCount: rows[0]?.count || 0,
    };
  }

  /**
   * Compute system tender totals from completed Payment records for a branch on a business date.
   * Handles both negative and positive refund amounts safely using absolute values in integer paise.
   */
  static async getSystemTotals(organizationId, branchId, businessDate) {
    if (!branchId)
      throw new AppError("BranchId is required for system totals", 400);

    const branch = await Branch.findById(branchId).lean();
    if (!branch) throw new AppError("Branch not found", 404);

    const timezone = FinanceService._normalizeTimezone(branch.timezone || "Asia/Kolkata");
    const { startUtc, endUtc } = FinanceService.getBranchDayBounds(
      businessDate,
      timezone,
    );

    const {
      tendersPaise,
      totalCollectedPaise,
      totalRefundedPaise,
      netExpectedPaise,
    } = await FinanceService._aggregatePaymentTotalsPaise({
      organizationId,
      branchId,
      startUtc,
      endUtc,
    });

    // Check if closure already exists for this date
    const existingClosure = await DayClosure.findOne({
      organizationId,
      branchId,
      businessDate,
    }).lean();

    const isLegacyLocked =
      existingClosure &&
      (existingClosure.status === "submitted" || existingClosure.status === "approved");

    return {
      businessDate,
      branchId,
      branchTimezone: timezone,
      systemTotals: {
        cash: tendersPaise.cash / 100,
        card: tendersPaise.card / 100,
        upi: tendersPaise.upi / 100,
        other: tendersPaise.other / 100,
        totalCollected: totalCollectedPaise / 100,
        totalRefunded: totalRefundedPaise / 100,
        netExpected: netExpectedPaise / 100,
      },
      alreadyClosed: Boolean(isLegacyLocked),
      existingClosureId: existingClosure
        ? existingClosure._id.toString()
        : null,
      existingClosureStatus: existingClosure?.status || null,
    };
  }

  /**
   * Helper to detect unresolved prior closures OR unclosed gap days that had cash activity.
   * Holidays with zero cash activity are cleanly skipped without warnings.
   */
  static async _findUnresolvedPreviousState({
    organizationId,
    branchId,
    businessDate,
    timezone,
    session = null,
  }) {
    const unresolvedQuery = DayClosure.find({
      organizationId,
      branchId,
      businessDate: { $lt: businessDate },
      status: { $in: ["open", "submitted", "correction_required", "reopened"] },
    })
      .sort({ businessDate: -1 })
      .select("_id businessDate status")
      .lean();
    if (session) unresolvedQuery.session(session);
    const unresolvedClosures = await unresolvedQuery;

    const prevApprovedQuery = DayClosure.findOne({
      organizationId,
      branchId,
      businessDate: { $lt: businessDate },
      status: "approved",
      opening: { $exists: true },
    })
      .sort({ businessDate: -1 })
      .lean();
    if (session) prevApprovedQuery.session(session);
    const previousApprovedClosure = await prevApprovedQuery;

    // Detect any unclosed prior dates after the last approved closure that had actual cash payments/refunds
    const missingClosureDates = [];
    const { startUtc: currentDayStartUtc } = FinanceService.getBranchDayBounds(
      businessDate,
      timezone
    );

    let gapSearchStartUtc = null;
    if (previousApprovedClosure) {
      const { endUtc: prevApprovedEndUtc } = FinanceService.getBranchDayBounds(
        previousApprovedClosure.businessDate,
        timezone
      );
      gapSearchStartUtc = new Date(prevApprovedEndUtc.getTime() + 1);
    } else {
      const initQuery = DayClosure.findOne({
        organizationId,
        branchId,
        "opening.isInitialSetup": true,
      })
        .select("businessDate")
        .lean();
      if (session) initQuery.session(session);
      const initClosure = await initQuery;
      if (initClosure && initClosure.businessDate < businessDate) {
        const { startUtc: initStartUtc } = FinanceService.getBranchDayBounds(
          initClosure.businessDate,
          timezone
        );
        gapSearchStartUtc = initStartUtc;
      }
    }

    if (gapSearchStartUtc && gapSearchStartUtc < currentDayStartUtc) {
      const gapCashQuery = Payment.find({
        organizationId,
        branchId,
        method: "cash",
        status: "completed",
        isDeleted: false,
        paymentDate: { $gte: gapSearchStartUtc, $lt: currentDayStartUtc },
      })
        .select("paymentDate")
        .lean();
      if (session) gapCashQuery.session(session);
      const gapCashPayments = await gapCashQuery;

      if (gapCashPayments.length > 0) {
        const candidateDates = new Set(
          gapCashPayments.map((p) =>
            FinanceService.formatDateInTimezone(p.paymentDate, timezone)
          )
        );
        const existingInRangeQuery = DayClosure.find({
          organizationId,
          branchId,
          businessDate: { $in: Array.from(candidateDates) },
        })
          .select("businessDate")
          .lean();
        if (session) existingInRangeQuery.session(session);
        const existingDates = new Set(
          (await existingInRangeQuery).map((c) => c.businessDate)
        );
        for (const d of candidateDates) {
          if (d < businessDate && !existingDates.has(d)) {
            missingClosureDates.push(d);
          }
        }
        missingClosureDates.sort();
      }
    }

    return {
      previousApprovedClosure,
      unresolvedClosures: unresolvedClosures.map((c) => ({
        id: c._id.toString(),
        businessDate: c.businessDate,
        status: c.status,
      })),
      missingClosureDates,
      hasUnresolvedPrevious:
        unresolvedClosures.length > 0 || missingClosureDates.length > 0,
    };
  }

  /**
   * Main Cash Register status for an active branch and businessDate (integer-paise contract).
   */
  static async getCashRegisterStatus(organizationId, branchId, businessDate) {
    if (!branchId || branchId === "all") {
      throw new AppError("Select a specific branch to view cash register status.", 400);
    }

    const branch = await Branch.findById(branchId).lean();
    if (!branch) throw new AppError("Branch not found", 404);
    const timezone = FinanceService._normalizeTimezone(branch.timezone || "Asia/Kolkata");

    const initDoc = await DayClosure.findOne({
      organizationId,
      branchId,
      "opening.isInitialSetup": true,
    })
      .select("_id businessDate")
      .lean();

    const isInitialized = Boolean(initDoc);

    let legacyReference = null;
    if (!isInitialized) {
      const legacy = await DayClosure.findOne({
        organizationId,
        branchId,
        status: "approved",
        "opening.isInitialSetup": { $ne: true },
      })
        .sort({ businessDate: -1 })
        .select("businessDate physicalCounts.cash")
        .lean();

      if (legacy) {
        const cashVal = legacy.physicalCounts?.cash;
        const valid = typeof cashVal === "number" && Number.isFinite(cashVal) && cashVal >= 0;
        legacyReference = valid
          ? {
              available: true,
              businessDate: legacy.businessDate,
              referenceCashPaise: Math.round(cashVal * 100),
              note: "Reference only — verify physical drawer cash before initializing.",
            }
          : {
              available: false,
              businessDate: legacy.businessDate || null,
              referenceCashPaise: null,
              note: "Legacy cash count missing or invalid. Perform a fresh physical drawer count.",
            };
      }
    }

    const {
      previousApprovedClosure,
      unresolvedClosures,
      missingClosureDates,
    } = await FinanceService._findUnresolvedPreviousState({
      organizationId,
      branchId,
      businessDate,
      timezone,
    });

    const expectedOpeningCashPaise = previousApprovedClosure
      ? (previousApprovedClosure.cashRegisterSummary?.remainingRegisterCashPaise ??
        Math.round((previousApprovedClosure.physicalCounts?.cash || 0) * 100))
      : 0;

    const currentClosureDoc = await DayClosure.findOne({
      organizationId,
      branchId,
      businessDate,
    })
      .populate("submittedBy", "name email")
      .populate("approvedBy", "name email")
      .populate("opening.openedBy", "name email")
      .populate("opening.managerOverrideBy", "name email")
      .populate("opening.correctionHistory.correctedBy", "name email")
      .populate("carryForwardDrift.resolvedBy", "name email")
      .lean();

    const { startUtc, endUtc } = FinanceService.getBranchDayBounds(businessDate, timezone);
    const [paymentAgg, movementAgg] = await Promise.all([
      FinanceService._aggregatePaymentTotalsPaise({
        organizationId,
        branchId,
        startUtc,
        endUtc,
      }),
      FinanceService._aggregateCashMovementsOutPaise({
        organizationId,
        branchId,
        businessDate,
      }),
    ]);

    let currentClosure = null;
    if (currentClosureDoc) {
      currentClosureDoc.id = currentClosureDoc._id.toString();

      const liveOpeningCashPaise =
        currentClosureDoc.opening?.physicalOpeningCashPaise ?? 0;
      const isLiveEditable = ["open", "correction_required", "reopened"].includes(
        currentClosureDoc.status
      );

      const liveSummary = isLiveEditable
        ? {
            openingCashPaise: liveOpeningCashPaise,
            cashSalesPaise: paymentAgg.cashSalesPaise,
            cashRefundsPaise: paymentAgg.cashRefundsPaise,
            cashMovementsOutPaise: movementAgg.cashMovementsOutPaise,
            expectedClosingCashPaise:
              liveOpeningCashPaise +
              paymentAgg.cashSalesPaise -
              paymentAgg.cashRefundsPaise -
              movementAgg.cashMovementsOutPaise,
          }
        : currentClosureDoc.cashRegisterSummary || null;

      currentClosure = {
        ...currentClosureDoc,
        liveCashRegisterSummary: liveSummary,
        cashPaymentCount: paymentAgg.cashPaymentCount,
        cashRefundCount: paymentAgg.cashRefundCount,
        movementsCount: movementAgg.movementsCount,
        nonCashExpectedTotalsPaise: {
          cardPaise: paymentAgg.tendersPaise.card,
          upiPaise: paymentAgg.tendersPaise.upi,
          otherPaise: paymentAgg.tendersPaise.other,
        },
      };
    }

    return {
      branchId: branchId.toString(),
      businessDate,
      branchTimezone: timezone,
      isInitialized,
      legacyReference,
      expectedOpeningCashPaise,
      previousApprovedClosure: previousApprovedClosure
        ? {
            id: previousApprovedClosure._id.toString(),
            businessDate: previousApprovedClosure.businessDate,
            remainingRegisterCashPaise:
              previousApprovedClosure.cashRegisterSummary
                ?.remainingRegisterCashPaise ??
              Math.round((previousApprovedClosure.physicalCounts?.cash || 0) * 100),
          }
        : null,
      unresolvedPreviousClosures: unresolvedClosures,
      missingClosureDates,
      currentClosure,
      liveTotalsPaise: {
        cashSalesPaise: paymentAgg.cashSalesPaise,
        cashRefundsPaise: paymentAgg.cashRefundsPaise,
        cashMovementsOutPaise: movementAgg.cashMovementsOutPaise,
        cardPaise: paymentAgg.tendersPaise.card,
        upiPaise: paymentAgg.tendersPaise.upi,
        otherPaise: paymentAgg.tendersPaise.other,
      },
    };
  }

  /**
   * One-time branch Main Cash Register initialization (Manager/Owner only).
   */
  static async initializeCashRegister(organizationId, branchId, userId, payload) {
    if (!branchId || branchId === "all") {
      throw new AppError("Select a specific branch to initialize cash register.", 400);
    }

    const branch = await Branch.findById(branchId).lean();
    if (!branch) throw new AppError("Branch not found", 404);
    const timezone = FinanceService._normalizeTimezone(branch.timezone || "Asia/Kolkata");

    const {
      businessDate,
      initialOpeningCashPaise,
      notes = "",
      idempotencyKey = null,
    } = payload;
    const requestPayloadHash = FinanceService._sha256({
      businessDate,
      initialOpeningCashPaise,
    });

    try {
      return await runInTransaction(
        async (session) => {
          const existingInit = await DayClosure.findOne({
            organizationId,
            branchId,
            "opening.isInitialSetup": true,
          }).session(session);

          if (existingInit) {
            if (
              idempotencyKey &&
              existingInit.opening?.idempotencyKey === idempotencyKey &&
              existingInit.opening?.requestPayloadHash === requestPayloadHash
            ) {
              const obj = existingInit.toObject ? existingInit.toObject() : existingInit;
              obj.id = obj._id.toString();
              return { closure: obj, isIdempotentReplay: true };
            }
            throw new AppError(
              "Main Cash Register is already initialized for this branch.",
              409
            );
          }

          const existingForDate = await DayClosure.findOne({
            organizationId,
            branchId,
            businessDate,
          }).session(session);
          if (existingForDate) {
            throw new AppError(
              `A closure record already exists for ${businessDate}. Choose the current operating date to initialize.`,
              409
            );
          }

          const [created] = await DayClosure.create(
            [
              {
                organizationId,
                branchId,
                businessDate,
                branchTimezone: timezone,
                status: "open",
                opening: {
                  isInitialSetup: true,
                  previousClosureId: null,
                  expectedOpeningCashPaise: initialOpeningCashPaise,
                  physicalOpeningCashPaise: initialOpeningCashPaise,
                  openingDeltaPaise: 0,
                  openingDiscrepancyReason: "",
                  openedBy: userId,
                  openedAt: new Date(),
                  unresolvedPreviousWarning: false,
                  managerOverrideReason: "",
                  managerOverrideBy: null,
                  notes: notes.trim(),
                  idempotencyKey,
                  requestPayloadHash,
                },
              },
            ],
            { session }
          );

          const obj = created.toObject ? created.toObject() : created;
          obj.id = obj._id.toString();
          return { closure: obj, isIdempotentReplay: false };
        },
        { requireTransaction: true }
      );
    } catch (err) {
      if (err?.code === 11000) {
        throw new AppError(
          "Main Cash Register initialization conflict detected (already initialized for this branch or businessDate).",
          409
        );
      }
      throw err;
    }
  }

  /**
   * Daily opening & physical cash verification.
   */
  static async openCashRegister(organizationId, branchId, user, payload) {
    if (!branchId || branchId === "all") {
      throw new AppError("Select a specific branch to open cash register.", 400);
    }

    const branch = await Branch.findById(branchId).lean();
    if (!branch) throw new AppError("Branch not found", 404);
    const timezone = FinanceService._normalizeTimezone(branch.timezone || "Asia/Kolkata");

    const userId = user?._id || user?.userId;
    const {
      businessDate,
      physicalOpeningCashPaise,
      openingDiscrepancyReason = "",
      managerOverrideReason = "",
      idempotencyKey = null,
    } = payload;
    const requestPayloadHash = FinanceService._sha256({
      businessDate,
      physicalOpeningCashPaise,
    });

    try {
      return await runInTransaction(
        async (session) => {
          const initDoc = await DayClosure.findOne({
            organizationId,
            branchId,
            "opening.isInitialSetup": true,
          })
            .select("_id businessDate")
            .session(session);

          if (!initDoc) {
            throw new AppError(
              "Branch Main Cash Register must be initialized before daily opening.",
              409
            );
          }

          if (businessDate < initDoc.businessDate) {
            throw new AppError(
              `Cannot open register for ${businessDate} prior to initial setup date (${initDoc.businessDate}).`,
              400
            );
          }

          const existingForDate = await DayClosure.findOne({
            organizationId,
            branchId,
            businessDate,
          }).session(session);

          if (existingForDate) {
            if (
              existingForDate.status === "open" &&
              existingForDate.opening &&
              ((idempotencyKey &&
                existingForDate.opening.idempotencyKey === idempotencyKey &&
                existingForDate.opening.requestPayloadHash === requestPayloadHash) ||
                (!idempotencyKey &&
                  existingForDate.opening.requestPayloadHash === requestPayloadHash))
            ) {
              const obj = existingForDate.toObject
                ? existingForDate.toObject()
                : existingForDate;
              obj.id = obj._id.toString();
              return { closure: obj, isIdempotentReplay: true };
            }
            throw new AppError(
              `Register for ${businessDate} already exists (status: ${existingForDate.status}).`,
              409
            );
          }

          const {
            previousApprovedClosure,
            hasUnresolvedPrevious,
          } = await FinanceService._findUnresolvedPreviousState({
            organizationId,
            branchId,
            businessDate,
            timezone,
            session,
          });

          let managerOverrideBy = null;
          if (hasUnresolvedPrevious) {
            const canOverride = await hasUserPermission(user, "finance.edit");
            if (!canOverride) {
              throw new AppError(
                "A previous business day closure is unresolved. Manager permission (finance.edit) is required to authorize opening today's register.",
                403
              );
            }
            if (!managerOverrideReason || !managerOverrideReason.trim()) {
              throw new AppError(
                "A manager override reason is required when opening with an unresolved previous closure.",
                400
              );
            }
            managerOverrideBy = userId;
          }

          const expectedOpeningCashPaise = previousApprovedClosure
            ? (previousApprovedClosure.cashRegisterSummary
                ?.remainingRegisterCashPaise ??
              Math.round((previousApprovedClosure.physicalCounts?.cash || 0) * 100))
            : 0;

          const openingDeltaPaise =
            physicalOpeningCashPaise - expectedOpeningCashPaise;

          if (
            openingDeltaPaise !== 0 &&
            (!openingDiscrepancyReason || !openingDiscrepancyReason.trim())
          ) {
            throw new AppError(
              "An opening discrepancy reason is required when physical opening cash differs from expected carried-forward balance.",
              400
            );
          }

          const [created] = await DayClosure.create(
            [
              {
                organizationId,
                branchId,
                businessDate,
                branchTimezone: timezone,
                status: "open",
                opening: {
                  isInitialSetup: false,
                  previousClosureId: previousApprovedClosure?._id || null,
                  expectedOpeningCashPaise,
                  physicalOpeningCashPaise,
                  openingDeltaPaise,
                  openingDiscrepancyReason:
                    openingDeltaPaise === 0 ? "" : openingDiscrepancyReason.trim(),
                  openedBy: userId,
                  openedAt: new Date(),
                  unresolvedPreviousWarning: hasUnresolvedPrevious,
                  managerOverrideReason: hasUnresolvedPrevious
                    ? managerOverrideReason.trim()
                    : "",
                  managerOverrideBy,
                  idempotencyKey,
                  requestPayloadHash,
                },
              },
            ],
            { session }
          );

          const obj = created.toObject ? created.toObject() : created;
          obj.id = obj._id.toString();
          return { closure: obj, isIdempotentReplay: false };
        },
        { requireTransaction: true }
      );
    } catch (err) {
      if (err?.code === 11000) {
        throw new AppError(
          `Concurrent opening detected for ${businessDate}. Please refresh register status.`,
          409
        );
      }
      throw err;
    }
  }

  /**
   * Append-only cash movement (transfer_to_safe, bank_deposit, owner_withdrawal).
   */
  static async recordCashMovement(organizationId, branchId, userId, payload) {
    if (!branchId || branchId === "all") {
      throw new AppError("Select a specific branch to record cash movements.", 400);
    }

    const {
      businessDate,
      type,
      amountPaise,
      destination,
      reason,
      referenceNumber = "",
      receiptAttachmentUrl = "",
      receiverConfirmation = null,
      idempotencyKey,
    } = payload;

    const requestPayloadHash = FinanceService._sha256({
      businessDate,
      type,
      amountPaise,
      destination: destination.trim(),
      reason: reason.trim(),
      referenceNumber: referenceNumber.trim(),
    });

    try {
      return await runInTransaction(
        async (session) => {
          const existingMovement = await CashRegisterMovement.findOne({
            organizationId,
            branchId,
            idempotencyKey,
          }).session(session);

          if (existingMovement) {
            if (existingMovement.requestPayloadHash !== requestPayloadHash) {
              throw new AppError(
                "Idempotency key reuse with differing cash movement parameters.",
                409
              );
            }
            const obj = existingMovement.toObject
              ? existingMovement.toObject()
              : existingMovement;
            obj.id = obj._id.toString();
            return { movement: obj, isIdempotentReplay: true };
          }

          const closure = await DayClosure.findOne({
            organizationId,
            branchId,
            businessDate,
          }).session(session);

          if (!closure) {
            throw new AppError(
              `Main Cash Register must be opened for ${businessDate} before recording cash movements.`,
              409
            );
          }

          if (
            !["open", "correction_required", "reopened"].includes(closure.status)
          ) {
            throw new AppError(
              `Cash movements cannot be recorded while closure status is '${closure.status}'. A manager must return or reopen the closure first.`,
              409
            );
          }

          const isConfirmed = Boolean(receiverConfirmation?.confirmed);
          let confirmerName = "";
          if (isConfirmed) {
            const confirmer = await User.findById(userId).select("name").session(session);
            confirmerName = confirmer?.name || "";
          }
          const [created] = await CashRegisterMovement.create(
            [
              {
                organizationId,
                branchId,
                dayClosureId: closure._id,
                businessDate,
                type,
                amountPaise,
                destination: destination.trim(),
                reason: reason.trim(),
                referenceNumber: referenceNumber.trim(),
                receiptAttachmentUrl: receiptAttachmentUrl.trim(),
                receiverConfirmation: {
                  confirmed: isConfirmed,
                  receiverName:
                    receiverConfirmation?.receiverName?.trim() || "",
                  confirmedByName: confirmerName,
                  confirmedByUserId: isConfirmed ? userId : null,
                  confirmedAt: isConfirmed ? new Date() : null,
                  confirmationNote:
                    receiverConfirmation?.confirmationNote?.trim() || "",
                },
                createdBy: userId,
                movedAt: new Date(),
                idempotencyKey,
                requestPayloadHash,
              },
            ],
            { session }
          );

          const obj = created.toObject ? created.toObject() : created;
          obj.id = obj._id.toString();
          return { movement: obj, isIdempotentReplay: false };
        },
        { requireTransaction: true }
      );
    } catch (err) {
      if (err?.code === 11000) {
        throw new AppError(
          "Duplicate cash movement submission detected for this idempotency key.",
          409
        );
      }
      throw err;
    }
  }

  /**
   * Confirm receiver receipt for an existing append-only cash movement.
   * This performs a narrowly scoped embedded-field update; all movement
   * financial fields remain immutable and general append-only hooks remain unchanged.
   */
  static async confirmCashMovementReceiver(
    organizationId,
    branchId,
    movementId,
    confirmerUserId,
    payload
  ) {
    if (!branchId || branchId === "all") {
      throw new AppError("Select a specific branch to confirm receiver receipt.", 400);
    }

    const receiverName = payload.receiverName.trim();
    const confirmationNote = payload.confirmationNote?.trim() || "";
    const idempotencyKey = payload.idempotencyKey.trim();
    const payloadHash = FinanceService._sha256({
      receiverName,
      confirmationNote,
    });

    try {
      return await runInTransaction(async (session) => {
      const movement = await CashRegisterMovement.findOne({
        _id: movementId,
        organizationId,
        branchId,
      }).session(session);

      if (!movement) {
        throw new AppError("Cash movement not found", 404);
      }

      if (movement.receiverConfirmation?.confirmed) {
        const originalKey =
          movement.receiverConfirmation.confirmationIdempotencyKey;
        const originalHash =
          movement.receiverConfirmation.confirmationPayloadHash;

        if (!originalKey || !originalHash) {
          throw new AppError(
            "Movement is already confirmed. Legacy confirmations cannot be replayed without original idempotency metadata.",
            409
          );
        }
        if (originalKey !== idempotencyKey) {
          throw new AppError(
            "Idempotency key has already been used for a different confirmation.",
            409
          );
        }
        if (originalHash !== payloadHash) {
          throw new AppError(
            "Idempotency key reuse with differing receiver confirmation payload.",
            409
          );
        }

        const obj = movement.toObject ? movement.toObject() : movement;
        obj.id = obj._id.toString();
        return { movement: obj, isIdempotentReplay: true };
      }

      const closure = await DayClosure.findOne({
        organizationId,
        branchId,
        businessDate: movement.businessDate,
      }).session(session);

      if (!closure) {
        throw new AppError("Related day closure not found", 404);
      }

      if (!["open", "correction_required", "reopened"].includes(closure.status)) {
        throw new AppError(
          `Receiver confirmation cannot be recorded while closure status is '${closure.status}'.`,
          409
        );
      }

      const confirmer = await User.findById(confirmerUserId).select("name").session(session);
      if (!confirmer) {
        throw new AppError("Confirmer account not found", 404);
      }

      const confirmedAt = new Date();
      const filter = {
        _id: new mongoose.Types.ObjectId(movementId),
        organizationId: new mongoose.Types.ObjectId(organizationId),
        branchId: new mongoose.Types.ObjectId(branchId),
        "receiverConfirmation.confirmed": { $ne: true },
      };

      // Narrow native update exception: only confirmation fields are changed.
      // The schema-level append-only hooks remain unchanged for all normal writes.
      const updateResult = await CashRegisterMovement.collection.updateOne(
        filter,
        {
          $set: {
            "receiverConfirmation.confirmed": true,
            "receiverConfirmation.receiverName": receiverName,
            "receiverConfirmation.confirmationIdempotencyKey": idempotencyKey,
            "receiverConfirmation.confirmationPayloadHash": payloadHash,
            "receiverConfirmation.confirmedByName": confirmer.name,
            "receiverConfirmation.confirmedByUserId": confirmerUserId,
            "receiverConfirmation.confirmedAt": confirmedAt,
            "receiverConfirmation.confirmationNote": confirmationNote,
          },
        },
        { session }
      );

      if (updateResult.matchedCount !== 1) {
        const confirmedMovement = await CashRegisterMovement.findById(movementId).session(session);
        if (confirmedMovement?.receiverConfirmation?.confirmed) {
          const originalKey =
            confirmedMovement.receiverConfirmation.confirmationIdempotencyKey;
          const originalHash =
            confirmedMovement.receiverConfirmation.confirmationPayloadHash;
          if (originalKey !== idempotencyKey) {
            throw new AppError(
              "Idempotency key has already been used for a different confirmation.",
              409
            );
          }
          if (originalHash !== payloadHash) {
            throw new AppError(
              "Idempotency key reuse with differing receiver confirmation payload.",
              409
            );
          }
          const replay = confirmedMovement.toObject
            ? confirmedMovement.toObject()
            : confirmedMovement;
          replay.id = replay._id.toString();
          return { movement: replay, isIdempotentReplay: true };
        }
        throw new AppError("Receiver confirmation changed concurrently. Refresh and retry.", 409);
      }

      const auditLogService = new AuditLogService();
      await auditLogService.createAuditLog(
        {
          action: AUDIT_ACTIONS.CASH_MOVEMENT_RECEIVER_CONFIRMED,
          entityType: "CashRegisterMovement",
          entityId: movementId,
          branchId,
          description: `Receiver confirmation recorded for cash movement ${movementId}`,
          metadata: {
            businessDate: movement.businessDate,
            amountPaise: movement.amountPaise,
            type: movement.type,
            destination: movement.destination,
            receiverName,
            confirmationNote,
            confirmedAt,
            idempotencyKey,
            payloadHash,
          },
        },
        organizationId,
        confirmerUserId,
        session
      );

      const updated = await CashRegisterMovement.findById(movementId).session(session);
        const obj = updated.toObject ? updated.toObject() : updated;
        obj.id = obj._id.toString();
        return { movement: obj, isIdempotentReplay: false };
      }, { requireTransaction: true });
    } catch (err) {
      if (err?.code === 11000) {
        throw new AppError(
          "Idempotency key has already been used for a receiver confirmation.",
          409
        );
      }
      throw err;
    }
  }

  static async listCashMovements(organizationId, branchId, businessDate) {
    if (!branchId || branchId === "all") {
      throw new AppError("Select a specific branch to view cash movements.", 400);
    }

    const movements = await CashRegisterMovement.find({
      organizationId,
      branchId,
      businessDate,
    })
      .sort({ movedAt: -1, _id: -1 })
      .populate("createdBy", "name email")
      .populate("receiverConfirmation.confirmedByUserId", "name email")
      .lean();

    const totalOutPaise = movements.reduce((sum, m) => sum + (m.amountPaise || 0), 0);

    return {
      businessDate,
      movements: movements.map((m) => ({ ...m, id: m._id.toString() })),
      totalOutPaise,
    };
  }

  /**
   * Shared transactional submission core for both legacy /day-closure (INR) and new /cash-register/close (paise).
   */
  static async _finalizeClosureSubmission({
    organizationId,
    branchId,
    userId,
    businessDate,
    physicalCountsPaise,
    discrepancyReason = "",
    idempotencyKey = null,
    isCashRegisterEndpoint = false,
  }) {
    if (!branchId || branchId === "all") {
      throw new AppError(
        "Select a specific branch to submit register closure.",
        400,
      );
    }

    const branch = await Branch.findById(branchId).lean();
    if (!branch) throw new AppError("Branch not found", 404);
    const timezone = FinanceService._normalizeTimezone(branch.timezone || "Asia/Kolkata");
    const branchTodayDate = FinanceService.formatDateInTimezone(
      new Date(),
      timezone
    );

    if (businessDate > branchTodayDate) {
      throw new AppError(
        `Cannot submit register closure for future business date ${businessDate}.`,
        400
      );
    }

    const { cashPaise, cardPaise, upiPaise, otherPaise } = physicalCountsPaise;
    const requestPayloadHash = FinanceService._sha256({
      businessDate,
      cashPaise,
      cardPaise,
      upiPaise,
      otherPaise,
      discrepancyReason: (discrepancyReason || "").trim(),
    });

    return runInTransaction(
      async (session) => {
        const existing = await DayClosure.findOne({
          organizationId,
          branchId,
          businessDate,
        }).session(session);

        if (isCashRegisterEndpoint && !existing) {
          throw new AppError(
            `Main Cash Register must be opened for ${businessDate} before closing.`,
            409
          );
        }

        if (existing) {
          if (existing.status === "submitted" || existing.status === "approved") {
            if (
              idempotencyKey &&
              existing.closingIdempotencyKey === idempotencyKey &&
              existing.closingPayloadHash === requestPayloadHash
            ) {
              const obj = existing.toObject ? existing.toObject() : existing;
              obj.id = obj._id.toString();
              return { closure: obj, isIdempotentReplay: true };
            }
            throw new AppError(
              `Day closure for this branch and businessDate already exists (Status: ${existing.status}).`,
              409
            );
          }

          if (!["open", "correction_required", "reopened"].includes(existing.status)) {
            throw new AppError(
              `Cannot submit closure when status is '${existing.status}'.`,
              409
            );
          }
        }

        const { startUtc, endUtc } = FinanceService.getBranchDayBounds(
          businessDate,
          timezone
        );

        const [paymentAgg, movementAgg] = await Promise.all([
          FinanceService._aggregatePaymentTotalsPaise({
            organizationId,
            branchId,
            startUtc,
            endUtc,
            session,
          }),
          FinanceService._aggregateCashMovementsOutPaise({
            organizationId,
            branchId,
            businessDate,
            session,
          }),
        ]);

        const hasOpening = Boolean(existing?.opening);
        const openingCashPaise = hasOpening
          ? existing.opening.physicalOpeningCashPaise
          : 0;
        const cashMovementsOutPaise = hasOpening
          ? movementAgg.cashMovementsOutPaise
          : 0;

        const expectedCashPaise = hasOpening
          ? openingCashPaise +
            paymentAgg.cashSalesPaise -
            paymentAgg.cashRefundsPaise -
            cashMovementsOutPaise
          : paymentAgg.tendersPaise.cash;

        const expectedCardPaise = paymentAgg.tendersPaise.card;
        const expectedUpiPaise = paymentAgg.tendersPaise.upi;
        const expectedOtherPaise = paymentAgg.tendersPaise.other;

        const cashDeltaPaise = cashPaise - expectedCashPaise;
        const cardDeltaPaise = cardPaise - expectedCardPaise;
        const upiDeltaPaise = upiPaise - expectedUpiPaise;
        const otherDeltaPaise = otherPaise - expectedOtherPaise;

        const totalCountedPaise = cashPaise + cardPaise + upiPaise + otherPaise;
        const netExpectedPaise =
          expectedCashPaise +
          expectedCardPaise +
          expectedUpiPaise +
          expectedOtherPaise;
        const totalDeltaPaise = totalCountedPaise - netExpectedPaise;

        const isBalanced =
          cashDeltaPaise === 0 &&
          cardDeltaPaise === 0 &&
          upiDeltaPaise === 0 &&
          otherDeltaPaise === 0;

        if (!isBalanced && (!discrepancyReason || !discrepancyReason.trim())) {
          throw new AppError(
            "A non-empty discrepancy reason is required when any tender delta is non-zero.",
            400
          );
        }

        const systemTotalsDoc = {
          cash: expectedCashPaise / 100,
          card: expectedCardPaise / 100,
          upi: expectedUpiPaise / 100,
          other: expectedOtherPaise / 100,
          totalCollected: paymentAgg.totalCollectedPaise / 100,
          totalRefunded: paymentAgg.totalRefundedPaise / 100,
          netExpected: netExpectedPaise / 100,
        };

        const physicalCountsDoc = {
          cash: cashPaise / 100,
          card: cardPaise / 100,
          upi: upiPaise / 100,
          other: otherPaise / 100,
          totalCounted: totalCountedPaise / 100,
        };

        const discrepancyDoc = {
          cashDelta: cashDeltaPaise / 100,
          cardDelta: cardDeltaPaise / 100,
          upiDelta: upiDeltaPaise / 100,
          otherDelta: otherDeltaPaise / 100,
          totalDelta: totalDeltaPaise / 100,
          reason: isBalanced ? "" : discrepancyReason.trim(),
        };

        const cashRegisterSummaryDoc = hasOpening
          ? {
              openingCashPaise,
              cashSalesPaise: paymentAgg.cashSalesPaise,
              cashRefundsPaise: paymentAgg.cashRefundsPaise,
              cashMovementsOutPaise,
              expectedClosingCashPaise: expectedCashPaise,
              physicalClosingCashPaise: cashPaise,
              closingCashDeltaPaise: cashDeltaPaise,
              remainingRegisterCashPaise: cashPaise,
            }
          : undefined;

        let savedDoc;
        if (existing) {
          existing.branchTimezone = timezone;
          existing.submittedBy = userId;
          existing.submittedAt = new Date();
          existing.status = "submitted";
          existing.reconciliationResult = isBalanced ? "balanced" : "discrepant";
          existing.systemTotals = systemTotalsDoc;
          existing.physicalCounts = physicalCountsDoc;
          existing.discrepancy = discrepancyDoc;
          if (cashRegisterSummaryDoc) {
            existing.cashRegisterSummary = cashRegisterSummaryDoc;
          }
          existing.closingIdempotencyKey = idempotencyKey;
          existing.closingPayloadHash = requestPayloadHash;

          if (existing.revisionHistory?.length > 0) {
            const latestRev =
              existing.revisionHistory[existing.revisionHistory.length - 1];
            if (!latestRev.resubmittedAt) {
              latestRev.resubmittedBy = userId;
              latestRev.resubmittedAt = new Date();
            }
          }

          await existing.save({ session });
          savedDoc = existing;
        } else {
          const closureDocs = await DayClosure.create(
            [
              {
                organizationId,
                branchId,
                businessDate,
                branchTimezone: timezone,
                submittedBy: userId,
                submittedAt: new Date(),
                status: "submitted",
                reconciliationResult: isBalanced ? "balanced" : "discrepant",
                systemTotals: systemTotalsDoc,
                physicalCounts: physicalCountsDoc,
                discrepancy: discrepancyDoc,
                closingIdempotencyKey: idempotencyKey,
                closingPayloadHash: requestPayloadHash,
              },
            ],
            { session }
          );
          savedDoc = closureDocs[0];
        }

        const createdDoc = savedDoc.toObject ? savedDoc.toObject() : savedDoc;
        createdDoc.id = createdDoc._id.toString();
        await emitFinanceDayClosureOutboxEvent({
          eventType: "finance.day_closure_submitted",
          closure: createdDoc,
          session,
        });
        return { closure: createdDoc, isIdempotentReplay: false };
      },
      { requireTransaction: true }
    );
  }

  /**
   * Legacy decimal-INR end-of-day register closure (backward compatible).
   */
  static async submitDayClosure(organizationId, branchId, userId, payload) {
    const { businessDate, physicalCounts, discrepancyReason } = payload;
    const { closure } = await FinanceService._finalizeClosureSubmission({
      organizationId,
      branchId,
      userId,
      businessDate,
      physicalCountsPaise: {
        cashPaise: Math.round((Number(physicalCounts.cash) || 0) * 100),
        cardPaise: Math.round((Number(physicalCounts.card) || 0) * 100),
        upiPaise: Math.round((Number(physicalCounts.upi) || 0) * 100),
        otherPaise: Math.round((Number(physicalCounts.other) || 0) * 100),
      },
      discrepancyReason,
      isCashRegisterEndpoint: false,
    });
    return closure;
  }

  /**
   * Integer-paise Main Cash Register end-of-day closure submission.
   */
  static async submitCashRegisterClose(organizationId, branchId, userId, payload) {
    const {
      businessDate,
      physicalCountsPaise,
      discrepancyReason = "",
      idempotencyKey = null,
    } = payload;
    return await FinanceService._finalizeClosureSubmission({
      organizationId,
      branchId,
      userId,
      businessDate,
      physicalCountsPaise,
      discrepancyReason,
      idempotencyKey,
      isCashRegisterEndpoint: true,
    });
  }

  /**
   * Return a submitted closure for correction (Manager/authorized user; self-return permitted, self-approval still prohibited).
   */
  static async returnForCorrection(
    organizationId,
    closureId,
    branchId,
    managerUserId,
    reason
  ) {
    return await runInTransaction(
      async (session) => {
        const filter = { _id: closureId, organizationId };
        if (branchId && branchId !== "all") filter.branchId = branchId;

        const closure = await DayClosure.findOne(filter).session(session);
        if (!closure) throw new AppError("Day closure not found", 404);

        if (closure.status !== "submitted") {
          throw new AppError(
            `Only 'submitted' closures can be returned for correction (current status: '${closure.status}').`,
            409
          );
        }

        const snapshot = {
          systemTotals: closure.systemTotals?.toObject
            ? closure.systemTotals.toObject()
            : closure.systemTotals,
          physicalCounts: closure.physicalCounts?.toObject
            ? closure.physicalCounts.toObject()
            : closure.physicalCounts,
          discrepancy: closure.discrepancy?.toObject
            ? closure.discrepancy.toObject()
            : closure.discrepancy,
          cashRegisterSummary: closure.cashRegisterSummary?.toObject
            ? closure.cashRegisterSummary.toObject()
            : closure.cashRegisterSummary || null,
          reconciliationResult: closure.reconciliationResult,
          submittedBy: closure.submittedBy,
          submittedAt: closure.submittedAt,
        };

        closure.revisionHistory.push({
          revisionNumber: (closure.revisionHistory?.length || 0) + 1,
          revisionType: "submitted_correction",
          actorId: managerUserId,
          actionAt: new Date(),
          reason: reason.trim(),
          previousSnapshot: snapshot,
        });
        closure.status = "correction_required";

        await closure.save({ session });
        const obj = closure.toObject ? closure.toObject() : closure;
        obj.id = obj._id.toString();
        return { closure: obj, previousSnapshot: snapshot };
      },
      { requireTransaction: true }
    );
  }

  /**
   * Reopen an approved closure for audited late-transaction correction.
   */
  static async reopenDayClosure(
    organizationId,
    closureId,
    branchId,
    managerUserId,
    reason
  ) {
    return await runInTransaction(
      async (session) => {
        const filter = { _id: closureId, organizationId };
        if (branchId && branchId !== "all") filter.branchId = branchId;

        const closure = await DayClosure.findOne(filter).session(session);
        if (!closure) throw new AppError("Day closure not found", 404);

        if (closure.status !== "approved") {
          throw new AppError(
            `Only 'approved' closures can be reopened (current status: '${closure.status}').`,
            409
          );
        }

        const snapshot = {
          systemTotals: closure.systemTotals?.toObject
            ? closure.systemTotals.toObject()
            : closure.systemTotals,
          physicalCounts: closure.physicalCounts?.toObject
            ? closure.physicalCounts.toObject()
            : closure.physicalCounts,
          discrepancy: closure.discrepancy?.toObject
            ? closure.discrepancy.toObject()
            : closure.discrepancy,
          cashRegisterSummary: closure.cashRegisterSummary?.toObject
            ? closure.cashRegisterSummary.toObject()
            : closure.cashRegisterSummary || null,
          reconciliationResult: closure.reconciliationResult,
          submittedBy: closure.submittedBy,
          submittedAt: closure.submittedAt,
          approvedBy: closure.approvedBy,
          approvedAt: closure.approvedAt,
          managerNotes: closure.managerNotes,
        };

        closure.revisionHistory.push({
          revisionNumber: (closure.revisionHistory?.length || 0) + 1,
          revisionType: "approved_reopen",
          actorId: managerUserId,
          actionAt: new Date(),
          reason: reason.trim(),
          previousSnapshot: snapshot,
        });
        closure.status = "reopened";
        closure.approvedBy = null;
        closure.approvedAt = null;

        await closure.save({ session });
        const obj = closure.toObject ? closure.toObject() : closure;
        obj.id = obj._id.toString();
        return { closure: obj, previousSnapshot: snapshot };
      },
      { requireTransaction: true }
    );
  }

  /**
   * Correct an open register's opening from its referenced approved previous closure.
   */
  static async correctOpeningCash(
    organizationId,
    closureId,
    branchId,
    managerUserId,
    correctedOpeningCashPaise,
    correctionReason
  ) {
    return await runInTransaction(
      async (session) => {
        const filter = { _id: closureId, organizationId };
        if (branchId && branchId !== "all") filter.branchId = branchId;

        const closure = await DayClosure.findOne(filter).session(session);
        if (!closure) throw new AppError("Day closure not found", 404);

        if (closure.status !== "open") {
          throw new AppError(
            "Opening cash can only be corrected while the register is open.",
            409
          );
        }

        if (!closure.opening || closure.opening.isInitialSetup) {
          throw new AppError(
            "Opening cash correction is not available for an initial setup record.",
            409
          );
        }

        const drift = closure.carryForwardDrift;
        const sourceClosureId = drift?.sourceClosureId;
        if (!sourceClosureId) {
          throw new AppError(
            "A matching previous approved closure is required for opening correction.",
            409
          );
        }

        const sourceClosure = await DayClosure.findOne({
          _id: sourceClosureId,
          organizationId,
          branchId: closure.branchId,
          status: "approved",
        }).session(session);

        if (!sourceClosure) {
          throw new AppError(
            "Referenced previous approved closure was not found.",
            404
          );
        }

        if (sourceClosure.businessDate >= closure.businessDate) {
          throw new AppError(
            "Referenced previous approved closure must precede the register business date.",
            409
          );
        }

        const sourceRemainingCashPaise =
          sourceClosure.cashRegisterSummary?.remainingRegisterCashPaise;
        if (
          !Number.isSafeInteger(sourceRemainingCashPaise) ||
          sourceRemainingCashPaise < 0
        ) {
          throw new AppError(
            "Referenced previous approved closure has no valid remaining register cash.",
            409
          );
        }

        if (correctedOpeningCashPaise !== sourceRemainingCashPaise) {
          throw new AppError(
            "Corrected opening cash must match the referenced previous approved closure's remaining register cash.",
            400
          );
        }

        const normalizedCorrectionReason = (correctionReason || "").trim();
        if (normalizedCorrectionReason.length < 10) {
          throw new AppError(
            "Correction reason must be at least 10 characters.",
            400
          );
        }

        const sourceClosureIdString = sourceClosureId.toString();
        const originalExpectedOpeningCashPaise =
          closure.opening.expectedOpeningCashPaise;
        const originalPhysicalOpeningCashPaise =
          closure.opening.physicalOpeningCashPaise;
        const originalOpeningDeltaPaise =
          closure.opening.openingDeltaPaise;
        const originalPreviousClosureId =
          closure.opening.previousClosureId;
        const correctedAt = new Date();
        const correctionHistory = closure.opening.correctionHistory || [];
        const latestCorrection =
          correctionHistory.length > 0
            ? correctionHistory[correctionHistory.length - 1]
            : null;
        const currentOpeningMatchesSource =
          originalPreviousClosureId?.toString() === sourceClosureIdString &&
          originalExpectedOpeningCashPaise === sourceRemainingCashPaise &&
          originalPhysicalOpeningCashPaise === sourceRemainingCashPaise &&
          originalOpeningDeltaPaise === 0;
        const latestCorrectionMatchesRequest =
          latestCorrection &&
          latestCorrection.sourceClosureId?.toString() ===
            sourceClosureIdString &&
          latestCorrection.correctedExpectedOpeningCashPaise ===
            sourceRemainingCashPaise &&
          latestCorrection.correctedPhysicalOpeningCashPaise ===
            sourceRemainingCashPaise &&
          latestCorrection.correctedOpeningDeltaPaise === 0 &&
          latestCorrection.reason === normalizedCorrectionReason;

        if (latestCorrectionMatchesRequest) {
          if (!currentOpeningMatchesSource) {
            throw new AppError(
              "Opening correction history exists but current opening values do not match.",
              409
            );
          }
          const obj = closure.toObject ? closure.toObject() : closure;
          obj.id = obj._id.toString();
          return { closure: obj, isIdempotentReplay: true };
        }

        if (currentOpeningMatchesSource) {
          throw new AppError(
            "Opening has already been corrected without a matching correction history entry.",
            409
          );
        }

        if (
          !drift?.hasUnresolvedDrift ||
          drift.sourceClosureId?.toString() !== sourceClosureIdString ||
          drift.revisedPreviousRemainingPaise !== sourceRemainingCashPaise
        ) {
          throw new AppError(
            "No matching unresolved carry-forward drift exists for this opening correction.",
            409
          );
        }

        closure.opening.expectedOpeningCashPaise =
          sourceRemainingCashPaise;
        closure.opening.physicalOpeningCashPaise =
          sourceRemainingCashPaise;
        closure.opening.openingDeltaPaise = 0;
        closure.opening.previousClosureId = sourceClosureId;

        closure.opening.correctionHistory.push({
          originalExpectedOpeningCashPaise,
          originalPhysicalOpeningCashPaise,
          originalOpeningDeltaPaise,
          correctedExpectedOpeningCashPaise: sourceRemainingCashPaise,
          correctedPhysicalOpeningCashPaise: sourceRemainingCashPaise,
          correctedOpeningDeltaPaise: 0,
          sourceClosureId,
          reason: normalizedCorrectionReason,
          correctedBy: managerUserId,
          correctedAt,
        });

        drift.hasUnresolvedDrift = false;
        drift.resolved = true;
        drift.resolvedBy = managerUserId;
        drift.resolvedAt = correctedAt;
        drift.resolutionNote =
          `Opening corrected to approved previous closure ${sourceClosure.businessDate} remaining cash: ${normalizedCorrectionReason}`;

        await closure.save({ session });
        const obj = closure.toObject ? closure.toObject() : closure;
        obj.id = obj._id.toString();
        return { closure: obj, isIdempotentReplay: false };
      },
      { requireTransaction: true }
    );
  }

  /**
   * Resolve a carry-forward drift alert without altering original or revised values.
   */
  static async resolveCarryForwardDrift(
    organizationId,
    closureId,
    branchId,
    managerUserId,
    resolutionNote
  ) {
    return await runInTransaction(
      async (session) => {
        const filter = { _id: closureId, organizationId };
        if (branchId && branchId !== "all") filter.branchId = branchId;

        const closure = await DayClosure.findOne(filter).session(session);
        if (!closure) throw new AppError("Day closure not found", 404);

        if (!closure.carryForwardDrift?.hasUnresolvedDrift) {
          throw new AppError(
            "No unresolved carry-forward drift exists on this day closure.",
            409
          );
        }

        closure.carryForwardDrift.hasUnresolvedDrift = false;
        closure.carryForwardDrift.resolved = true;
        closure.carryForwardDrift.resolvedBy = managerUserId;
        closure.carryForwardDrift.resolvedAt = new Date();
        closure.carryForwardDrift.resolutionNote = resolutionNote.trim();

        await closure.save({ session });
        const obj = closure.toObject ? closure.toObject() : closure;
        obj.id = obj._id.toString();
        return obj;
      },
      { requireTransaction: true }
    );
  }

  /**
   * Manager approval of day closure.
   * Enforces separation of duties, drift gate, and carry-forward drift detection on subsequent days.
   */
  static async approveDayClosure(
    organizationId,
    closureId,
    branchId,
    managerUserId,
    managerNotes = "",
  ) {
    return await runInTransaction(async (session) => {
      const filter = { _id: closureId, organizationId };
      if (branchId && branchId !== "all") filter.branchId = branchId;

      const closure = await DayClosure.findOne(filter).session(session);
      if (!closure) throw new AppError("Day closure not found", 404);

      if (closure.status === "approved") {
        throw new AppError("Day closure is already approved.", 400);
      }

      if (closure.status !== "submitted") {
        throw new AppError(
          `Only 'submitted' closures can be approved (current status: '${closure.status}').`,
          409
        );
      }

      // Enforce separation of duties: Submitter cannot approve their own register closure
      if (
        closure.submittedBy &&
        closure.submittedBy.toString() === managerUserId.toString()
      ) {
        throw new AppError(
          "Separation of duties: User cannot approve their own submitted day closure.",
          403,
        );
      }

      if (closure.carryForwardDrift?.hasUnresolvedDrift) {
        throw new AppError(
          "Unresolved carry-forward drift detected from an earlier reopened closure. Resolve the drift before approving.",
          409
        );
      }

      closure.status = "approved";
      closure.approvedBy = managerUserId;
      closure.approvedAt = new Date();
      closure.managerNotes = managerNotes ? managerNotes.trim() : "";

      if (closure.revisionHistory?.length > 0) {
        const latestRev =
          closure.revisionHistory[closure.revisionHistory.length - 1];
        if (!latestRev.reapprovedAt) {
          latestRev.reapprovedBy = managerUserId;
          latestRev.reapprovedAt = closure.approvedAt;
        }
      }

      await closure.save({ session });

      // Detect carry-forward drift if a subsequent day already opened with an outdated carried-forward amount
      if (closure.cashRegisterSummary) {
        const nextClosure = await DayClosure.findOne({
          organizationId,
          branchId: closure.branchId,
          businessDate: { $gt: closure.businessDate },
          opening: { $exists: true },
        })
          .sort({ businessDate: 1 })
          .session(session);

        if (nextClosure?.opening) {
          const originalExpected = nextClosure.opening.expectedOpeningCashPaise;
          const revisedRemaining =
            closure.cashRegisterSummary.remainingRegisterCashPaise;

          if (originalExpected !== revisedRemaining) {
            nextClosure.carryForwardDrift = {
              hasUnresolvedDrift: true,
              sourceClosureId: closure._id,
              sourceBusinessDate: closure.businessDate,
              originalExpectedOpeningPaise: originalExpected,
              revisedPreviousRemainingPaise: revisedRemaining,
              driftDeltaPaise: revisedRemaining - originalExpected,
              detectedAt: new Date(),
              resolved: false,
              resolvedBy: null,
              resolvedAt: null,
              resolutionNote: "",
            };
            await nextClosure.save({ session });
          }
        }
      }

      await emitFinanceDayClosureOutboxEvent({
        eventType: "finance.day_closure_approved",
        closure,
        session,
      });
      return closure;
    }, { requireTransaction: true });
  }

  /**
   * List closures with pagination and filters.
   */
  static async listDayClosures(organizationId, branchId, query = {}) {
    const filter = { organizationId };
    if (branchId && branchId !== "all") filter.branchId = branchId;

    if (query.startDate || query.endDate) {
      filter.businessDate = {};
      if (query.startDate) filter.businessDate.$gte = query.startDate;
      if (query.endDate) filter.businessDate.$lte = query.endDate;
    }
    if (query.status) filter.status = query.status;
    if (query.reconciliationResult) {
      filter.reconciliationResult = query.reconciliationResult;
    }

    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      DayClosure.find(filter)
        .sort({ businessDate: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate("submittedBy", "name email")
        .populate("approvedBy", "name email")
        .populate("opening.openedBy", "name email")
        .populate("opening.managerOverrideBy", "name email")
        .populate("opening.correctionHistory.correctedBy", "name email")
        .populate("carryForwardDrift.resolvedBy", "name email")
        .populate("branchId", "name timezone")
        .lean(),
      DayClosure.countDocuments(filter),
    ]);

    return {
      items: items.map((doc) => {
        doc.id = doc._id.toString();
        return doc;
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Single closure details.
   */
  static async getDayClosureById(organizationId, closureId, branchId = null) {
    const filter = { _id: closureId, organizationId };
    if (branchId && branchId !== "all") filter.branchId = branchId;

    const closure = await DayClosure.findOne(filter)
      .populate("submittedBy", "name email")
      .populate("approvedBy", "name email")
      .populate("opening.openedBy", "name email")
      .populate("opening.managerOverrideBy", "name email")
      .populate("opening.correctionHistory.correctedBy", "name email")
      .populate("carryForwardDrift.resolvedBy", "name email")
      .populate("revisionHistory.actorId", "name email")
      .populate("revisionHistory.resubmittedBy", "name email")
      .populate("revisionHistory.reapprovedBy", "name email")
      .populate("branchId", "name timezone")
      .lean();

    if (!closure) throw new AppError("Day closure not found", 404);
    closure.id = closure._id.toString();
    return closure;
  }

  /**
   * Operating Result (Qualified P&L) Aggregation.
   *
   * Formulations:
   * 1. Gross Revenue = Finalized Invoices in period.
   *    - Reconciled line-level stream distribution: Services, Retail Products, Memberships, Subscriptions.
   * 2. Refunds = Completed Payment Refunds in period (Payment.paymentDate).
   * 3. Net Revenue = Gross Invoiced - Customer Refunds.
   * 4. Cash Collections = Completed Payment Inflows by tender (Cash, Card, UPI, Other) minus tender refunds.
   * 5. Operating Overhead = Approved Expenses in period (Expense.expenseDate).
   *    - Non-stock procurement-linked expenses (sourceType: 'procurement_invoice') are preserved.
   * 6. Workforce Labor Cost = Finalized Payroll Records (PayrollRecord.status in ['approved', 'paid'])
   *    - Uses calculations.totalGrossPay which includes basic, allowances, and incentives.
   * 7. Qualified Operating Result = Net Revenue - (Operating Overhead + Finalized Payroll).
   */
  static async getOperatingProfit(
    organizationId,
    branchId,
    startDateStr,
    endDateStr,
  ) {
    const branch =
      branchId && branchId !== "all"
        ? await Branch.findById(branchId).lean()
        : null;
    const timezone = branch?.timezone || "Asia/Kolkata";

    const { startUtc } = FinanceService.getBranchDayBounds(
      startDateStr,
      timezone,
    );
    const { endUtc } = FinanceService.getBranchDayBounds(endDateStr, timezone);

    const orgId = new mongoose.Types.ObjectId(organizationId);
    const branchFilter =
      branchId && branchId !== "all"
        ? { branchId: new mongoose.Types.ObjectId(branchId) }
        : {};

    // -------------------------------------------------------------
    // 1. Gross Finalized Invoices & Revenue Stream Breakdown
    // -------------------------------------------------------------
    const invoiceMatch = {
      organizationId: orgId,
      ...branchFilter,
      status: "finalized",
      isDeleted: false,
      $or: [
        { finalizedAt: { $gte: startUtc, $lte: endUtc } },
        { finalizedAt: null, createdAt: { $gte: startUtc, $lte: endUtc } },
      ],
    };

    const [invoiceAgg, streamAgg] = await Promise.all([
      Invoice.aggregate([
        { $match: invoiceMatch },
        {
          $group: {
            _id: null,
            grossPaise: {
              $sum: { $round: [{ $multiply: ["$payableAmount", 100] }, 0] },
            },
            invoiceCount: { $sum: 1 },
          },
        },
      ]),
      Invoice.aggregate([
        { $match: invoiceMatch },
        { $unwind: "$lines" },
        { $match: { "lines.isDeleted": { $ne: true } } },
        {
          $group: {
            _id: "$lines.lineType",
            streamPaise: {
              $sum: {
                $round: [
                  {
                    $multiply: [
                      {
                        $ifNull: ["$lines.customerPayable", "$lines.lineTotal"],
                      },
                      100,
                    ],
                  },
                  0,
                ],
              },
            },
          },
        },
      ]),
    ]);

    const grossRevenuePaise = invoiceAgg[0]?.grossPaise || 0;
    const invoiceCount = invoiceAgg[0]?.invoiceCount || 0;

    const streams = {
      services: 0,
      retailProducts: 0,
      memberships: 0,
      subscriptions: 0,
    };

    for (const row of streamAgg) {
      const paise = row.streamPaise || 0;
      if (row._id === "service") streams.services += paise;
      else if (row._id === "product") streams.retailProducts += paise;
      else if (row._id === "membership") streams.memberships += paise;
      else if (row._id === "subscription") streams.subscriptions += paise;
    }

    // -------------------------------------------------------------
    // 2. Authoritative Completed Customer Refunds & Tender Collections
    // -------------------------------------------------------------
    const paymentMatch = {
      organizationId: orgId,
      ...branchFilter,
      status: "completed",
      isDeleted: false,
      paymentDate: { $gte: startUtc, $lte: endUtc },
    };

    const paymentAgg = await Payment.aggregate([
      { $match: paymentMatch },
      {
        $lookup: {
          from: Invoice.collection.name,
          let: { invId: "$invoiceId" },
          pipeline: [
            { $match: { $expr: { $eq: ["$_id", "$$invId"] } } },
            { $project: { _id: 0, status: 1, isDeleted: 1 } },
          ],
          as: "invoice",
        },
      },
      {
        $unwind: {
          path: "$invoice",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $group: {
          _id: {
            type: "$type",
            method: "$method",
            invoiceStatus: "$invoice.status",
            invoiceIsDeleted: "$invoice.isDeleted",
          },
          totalPaise: {
            $sum: { $round: [{ $multiply: [{ $abs: "$amount" }, 100] }, 0] },
          },
          count: { $sum: 1 },
        },
      },
    ]);

    // Separate P&L (accrual-matched) refunds from cash-basis drawer refunds:
    // - revenueRefundPaise: only refunds on finalized, non-deleted invoices (matches grossRevenue population)
    // - cashRefundPaise: all completed refunds in the period (matches actual cash/tender movement)
    let revenueRefundPaise = 0;
    let cashRefundPaise = 0;
    let collectionsPaise = 0;
    const tenders = { cash: 0, card: 0, upi: 0, other: 0 };

    for (const row of paymentAgg) {
      const { type, method, invoiceStatus, invoiceIsDeleted } = row._id;
      const paise = row.totalPaise;

      if (type === "refund") {
        cashRefundPaise += paise;
        if (invoiceStatus === "finalized" && invoiceIsDeleted !== true) {
          revenueRefundPaise += paise;
        }
        if (method === "cash") tenders.cash -= paise;
        else if (method === "card") tenders.card -= paise;
        else if (method === "upi") tenders.upi -= paise;
        else tenders.other -= paise;
      } else if (type === "payment") {
        collectionsPaise += paise;
        if (method === "cash") tenders.cash += paise;
        else if (method === "card") tenders.card += paise;
        else if (method === "upi") tenders.upi += paise;
        else tenders.other += paise;
      }
    }

    const netRevenuePaise = grossRevenuePaise - revenueRefundPaise;

    // -------------------------------------------------------------
    // 3. Approved Operating Overhead (Expenses)
    // Excludes inventory stock procurement expenses (sourceType: 'procurement_invoice' with stock/inventory categories)
    // and procurement liability settlements (sourceType: 'procurement_payment')
    // to strictly prevent double counting stock purchases with supplier payables,
    // while PRESERVING legitimate non-stock operational procurement costs (maintenance, cleaning, utilities, etc.).
    // -------------------------------------------------------------
    const expenseMatch = {
      organizationId: orgId,
      ...branchFilter,
      approvalStatus: "approved",
      isDeleted: false,
      $nor: [
        {
          sourceType: "procurement_invoice",
          category: {
            $in: [
              "supplies",
              "inventory_purchase",
              "inventory",
              "stock",
              "retail_products",
              "salon_consumables",
            ],
          },
        },
        { sourceType: "procurement_payment" },
      ],
      expenseDate: { $gte: startUtc, $lte: endUtc },
    };

    const [expenseAgg, nonStockInvoiceAgg] = await Promise.all([
      Expense.aggregate([
        { $match: expenseMatch },
        {
          $group: {
            _id: "$category",
            categoryPaise: {
              $sum: { $round: [{ $multiply: ["$amount", 100] }, 0] },
            },
          },
        },
      ]),
      SupplierInvoice.aggregate([
        {
          $match: {
            organizationId: orgId,
            ...branchFilter,
            invoiceType: "operating_expense",
            status: { $ne: "cancelled" },
            invoiceDate: { $gte: startUtc, $lte: endUtc },
          },
        },
        {
          $group: {
            _id: { $ifNull: ["$expenseCategory", "procurement_services"] },
            categoryPaise: {
              $sum: { $round: [{ $multiply: ["$totalAmount", 100] }, 0] },
            },
          },
        },
      ]),
    ]);

    const operatingExpenses = {};
    let totalExpensePaise = 0;
    for (const row of [...expenseAgg, ...nonStockInvoiceAgg]) {
      operatingExpenses[row._id] =
        (operatingExpenses[row._id] || 0) + row.categoryPaise / 100;
      totalExpensePaise += row.categoryPaise;
    }

    // -------------------------------------------------------------
    // 4. Authoritative Finalized Workforce Compensation (Payroll)
    // -------------------------------------------------------------
    // Derive monthYear strings falling within this date range
    const startMY = startDateStr.substring(0, 7);
    const endMY = endDateStr.substring(0, 7);

    const payrollMatch = {
      organizationId: orgId,
      ...branchFilter,
      status: { $in: ["approved", "paid"] },
      isDeleted: false,
      monthYear: { $gte: startMY, $lte: endMY },
    };

    const payrollAgg = await PayrollRecord.aggregate([
      { $match: payrollMatch },
      {
        $group: {
          _id: null,
          totalGrossPaise: {
            $sum: {
              $round: [{ $multiply: ["$calculations.totalGrossPay", 100] }, 0],
            },
          },
          approvedStaffCount: { $sum: 1 },
        },
      },
    ]);

    const finalizedGrossPayrollPaise = payrollAgg[0]?.totalGrossPaise || 0;
    const approvedStaffCount = payrollAgg[0]?.approvedStaffCount || 0;

    // Actual confirmed payroll disbursements in period:
    // Amount is already in integer paise in PayrollPayment.amountInPaise
    const disbursedAgg = await PayrollPayment.aggregate([
      {
        $match: {
          organizationId: orgId,
          ...branchFilter,
          status: "confirmed",
          paymentDate: { $gte: startUtc, $lte: endUtc },
        },
      },
      {
        $group: {
          _id: null,
          totalPaise: { $sum: "$amountInPaise" },
          disbursedCount: { $sum: 1 },
        },
      },
    ]);
    const actualDisbursedPayrollPaise = disbursedAgg[0]?.totalPaise || 0;
    const disbursedPaymentsCount = disbursedAgg[0]?.disbursedCount || 0;

    // -------------------------------------------------------------
    // 4b. Inventory Cost of Goods Sold (COGS) & Stock Shrinkage Aggregation
    // Considers service_consumption, pos_sale, negative adjustments (stock losses), and movement reversals.
    // Movement reversals subtract from COGS in their authoritative accounting period.
    // -------------------------------------------------------------
    const cogsMatch = {
      organizationId: orgId,
      ...branchFilter,
      $or: [
        { movementType: { $in: ["service_consumption", "pos_sale", "movement_reversal"] } },
        { movementType: "adjustment", quantityDelta: { $lt: 0 } },
      ],
      accountingDate: { $gte: startUtc, $lte: endUtc },
    };

    const cogsAgg = await StockMovement.aggregate([
      { $match: cogsMatch },
      {
        $group: {
          _id: null,
          totalValuedCostPaise: {
            $sum: {
              $cond: [
                { $eq: ["$movementType", "movement_reversal"] },
                { $multiply: [{ $ifNull: ["$totalCostPaise", 0] }, -1] },
                { $ifNull: ["$totalCostPaise", 0] },
              ],
            },
          },
          totalValuedQuantityMilli: {
            $sum: {
              $cond: [
                { $eq: ["$movementType", "movement_reversal"] },
                { $multiply: [{ $ifNull: ["$valuedQuantityMilli", 0] }, -1] },
                { $ifNull: ["$valuedQuantityMilli", 0] },
              ],
            },
          },
          totalUnvaluedQuantityMilli: {
            $sum: {
              $cond: [
                { $eq: ["$movementType", "movement_reversal"] },
                { $multiply: [{ $ifNull: ["$unvaluedQuantityMilli", 0] }, -1] },
                { $ifNull: ["$unvaluedQuantityMilli", 0] },
              ],
            },
          },
          unvaluedMovementCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $gt: [{ $ifNull: ["$unvaluedQuantityMilli", 0] }, 0] },
                    { $ne: ["$movementType", "movement_reversal"] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]);

    const cogsPaise = Math.max(0, cogsAgg[0]?.totalValuedCostPaise || 0);
    const valuedStockConsumptionUnits = (cogsAgg[0]?.totalValuedQuantityMilli || 0) / 1000;
    const unvaluedStockConsumptionUnits = (cogsAgg[0]?.totalUnvaluedQuantityMilli || 0) / 1000;
    const unvaluedMovementsCount = cogsAgg[0]?.unvaluedMovementCount || 0;
    const isCogsFullyValued = unvaluedMovementsCount === 0;

    // -------------------------------------------------------------
    // 5. Qualified Operating Result Calculation
    // Total recognized costs = Operating Expenses + Gross Payroll + Valued COGS
    // -------------------------------------------------------------
    const recognizedCostsPaise = totalExpensePaise + finalizedGrossPayrollPaise + cogsPaise;
    const operatingResultPaise = netRevenuePaise - recognizedCostsPaise;
    const operatingMarginPercentage =
      netRevenuePaise > 0
        ? Number(((operatingResultPaise / netRevenuePaise) * 100).toFixed(2))
        : 0;

    const costCoverageNotice = isCogsFullyValued
      ? (cogsPaise > 0
          ? "Operating Result reflects Net Revenue minus Approved Operating Expenses, Finalized Gross Payroll, and FIFO Valued Stock Consumption (COGS)."
          : "Operating Result reflects Net Revenue minus Approved Operating Expenses and Finalized Gross Payroll (No stock consumption recorded).")
      : `Operating Result (Before Unvalued Stock Consumption): ${unvaluedStockConsumptionUnits.toFixed(3)} units consumed across ${unvaluedMovementsCount} movements without purchase lot valuation. Unknown cost is not treated as zero cost.`;

    return {
      period: { startDate: startDateStr, endDate: endDateStr, timezone },
      costCoverageNotice,
      isCogsFullyValued,
      grossRevenue: grossRevenuePaise / 100,
      refunds: revenueRefundPaise / 100,
      netRevenue: netRevenuePaise / 100,
      invoiceCount,
      revenueStreams: {
        services: streams.services / 100,
        retailProducts: streams.retailProducts / 100,
        memberships: streams.memberships / 100,
        subscriptions: streams.subscriptions / 100,
      },
      collections: {
        cash: tenders.cash / 100,
        card: tenders.card / 100,
        upi: tenders.upi / 100,
        other: tenders.other / 100,
        totalCollected: collectionsPaise / 100,
        totalRefunded: cashRefundPaise / 100,
        netCollections: (collectionsPaise - cashRefundPaise) / 100,
      },
      operatingExpenses: {
        ...operatingExpenses,
        total: totalExpensePaise / 100,
      },
      workforceCosts: {
        finalizedGrossPayroll: finalizedGrossPayrollPaise / 100,
        approvedStaffCount,
        actualDisbursedPayroll: actualDisbursedPayrollPaise / 100,
        disbursedPaymentsCount,
      },
      inventoryCost: {
        cogs: cogsPaise / 100,
        cogsPaise,
        valuedConsumptionUnits: valuedStockConsumptionUnits,
        unvaluedConsumptionUnits: unvaluedStockConsumptionUnits,
        unvaluedMovementsCount,
        isFullyValued: isCogsFullyValued,
      },
      operatingProfit: operatingResultPaise / 100, // Preserved field for backward compatibility
      operatingResult: operatingResultPaise / 100,
      operatingMarginPercentage,
    };
  }

  /**
   * Financial Overview Alerts & Outstanding Obligations.
   *
   * Surfaces:
   * 1. Pending Expense Approvals (vouchers awaiting manager sign-off)
   * 2. Day Closure Drawer Discrepancies (unreconciled cash/card registers)
   * 3. Outstanding Supplier Obligations (unpaid or partially paid supplier invoices from Procurement)
   * 4. Outstanding Salary Obligations (approved payrolls awaiting disbursement from Payroll)
   */
  static async getFinancialAlertsAndObligations(
    organizationId,
    branchId = null,
  ) {
    const orgId = new mongoose.Types.ObjectId(organizationId);
    const branchFilter =
      branchId && branchId !== "all"
        ? { branchId: new mongoose.Types.ObjectId(branchId) }
        : {};

    const [
      pendingExpensesAgg,
      discrepantClosuresAgg,
      supplierInvoicesAgg,
      salaryObligationsAgg,
      carryForwardDriftCount,
    ] = await Promise.all([
      // 1. Pending Expense Approvals
      Expense.aggregate([
        {
          $match: {
            organizationId: orgId,
            ...branchFilter,
            approvalStatus: "pending_approval",
            isDeleted: false,
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            totalPaise: {
              $sum: { $round: [{ $multiply: ["$amount", 100] }, 0] },
            },
          },
        },
      ]),

      // 2. Drawer Discrepancies in submitted or unreconciled closures
      DayClosure.aggregate([
        {
          $match: {
            organizationId: orgId,
            ...branchFilter,
            reconciliationResult: "discrepant",
            status: "submitted",
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            totalDiscrepancyPaise: {
              $sum: {
                $round: [
                  { $multiply: [{ $abs: "$discrepancy.totalDelta" }, 100] },
                  0,
                ],
              },
            },
          },
        },
      ]),

      // 3. Outstanding Supplier Invoices (Procurement)
      // Authoritatively reconciles against actual SupplierPayment ledger while preserving support
      // for legacy records with cached amountPaid. Excludes cancelled invoices.
      SupplierInvoice.aggregate([
        {
          $match: {
            organizationId: orgId,
            ...branchFilter,
            status: { $in: ["unpaid", "partially_paid"] },
          },
        },
        {
          $lookup: {
            from: "supplierpayments",
            let: { invoiceId: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $eq: ["$supplierInvoiceId", "$$invoiceId"],
                  },
                },
              },
              {
                $group: {
                  _id: null,
                  totalPaidPaise: {
                    $sum: { $round: [{ $multiply: ["$amount", 100] }, 0] },
                  },
                  count: { $sum: 1 },
                },
              },
            ],
            as: "payments",
          },
        },
        {
          $addFields: {
            actualPaidPaise: {
              $ifNull: [{ $arrayElemAt: ["$payments.totalPaidPaise", 0] }, 0],
            },
            paymentsCount: {
              $ifNull: [{ $arrayElemAt: ["$payments.count", 0] }, 0],
            },
            totalAmountPaise: {
              $round: [{ $multiply: ["$totalAmount", 100] }, 0],
            },
            cachedAmountPaidPaise: {
              $round: [{ $multiply: [{ $ifNull: ["$amountPaid", 0] }, 100] }, 0],
            },
          },
        },
        {
          $addFields: {
            effectivePaidPaise: {
              $cond: [
                { $gt: ["$paymentsCount", 0] },
                "$actualPaidPaise",
                "$cachedAmountPaidPaise",
              ],
            },
          },
        },
        {
          $addFields: {
            outstandingPaise: {
              $max: [
                0,
                { $subtract: ["$totalAmountPaise", "$effectivePaidPaise"] },
              ],
            },
          },
        },
        {
          $match: {
            outstandingPaise: { $gt: 0 },
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            totalPayablePaise: { $sum: "$outstandingPaise" },
          },
        },
      ]),

      // 4. Outstanding Approved Payrolls Awaiting Settlement
      // In accordance with authoritative Payroll payment lifecycle:
      // Reconciles approved and paid payroll records against confirmed PayrollPayment disbursements.
      // Correctly accounts for partial payments (reducing net payable by confirmed amount),
      // in-flight attempts, failures, and reversals (which do not reduce obligations).
      PayrollRecord.aggregate([
        {
          $match: {
            organizationId: orgId,
            ...branchFilter,
            status: { $in: ["approved", "paid"] },
            isDeleted: false,
          },
        },
        {
          $lookup: {
            from: "payrollpayments",
            let: { recordId: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$payrollRecordId", "$$recordId"] },
                      { $eq: ["$status", "confirmed"] },
                    ],
                  },
                },
              },
              {
                $group: {
                  _id: null,
                  confirmedPaise: { $sum: "$amountInPaise" },
                  count: { $sum: 1 },
                },
              },
            ],
            as: "confirmedPayments",
          },
        },
        {
          $addFields: {
            confirmedPaymentsPaise: {
              $ifNull: [
                { $arrayElemAt: ["$confirmedPayments.confirmedPaise", 0] },
                0,
              ],
            },
            confirmedPaymentsCount: {
              $ifNull: [
                { $arrayElemAt: ["$confirmedPayments.count", 0] },
                0,
              ],
            },
            netPayablePaise: {
              $round: [{ $multiply: ["$calculations.netPayable", 100] }, 0],
            },
          },
        },
        {
          $addFields: {
            effectiveDisbursedPaise: {
              $cond: [
                { $gt: ["$confirmedPaymentsCount", 0] },
                "$confirmedPaymentsPaise",
                {
                  $cond: [
                    {
                      $and: [
                        { $eq: ["$status", "paid"] },
                        { $eq: ["$manualPaymentStatus", "confirmed"] },
                      ],
                    },
                    {
                      $ifNull: [
                        "$manualPaymentAmountInPaise",
                        "$netPayablePaise",
                      ],
                    },
                    0,
                  ],
                },
              ],
            },
          },
        },
        {
          $addFields: {
            outstandingPaise: {
              $max: [
                0,
                { $subtract: ["$netPayablePaise", "$effectiveDisbursedPaise"] },
              ],
            },
          },
        },
        {
          $match: {
            outstandingPaise: { $gt: 0 },
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            totalPayablePaise: { $sum: "$outstandingPaise" },
          },
        },
      ]),

      // 5. Unresolved Main Cash Register Carry-Forward Drift alerts
      DayClosure.countDocuments({
        organizationId: orgId,
        ...branchFilter,
        "carryForwardDrift.hasUnresolvedDrift": true,
      }),
    ]);

    return {
      pendingExpenseApprovals: {
        count: pendingExpensesAgg[0]?.count || 0,
        totalAmount: (pendingExpensesAgg[0]?.totalPaise || 0) / 100,
      },
      unreconciledClosures: {
        count: discrepantClosuresAgg[0]?.count || 0,
        totalDiscrepancy:
          (discrepantClosuresAgg[0]?.totalDiscrepancyPaise || 0) / 100,
      },
      outstandingSupplierInvoices: {
        count: supplierInvoicesAgg[0]?.count || 0,
        totalUnpaidAmount:
          (supplierInvoicesAgg[0]?.totalPayablePaise || 0) / 100,
      },
      outstandingPayrollObligations: {
        count: salaryObligationsAgg[0]?.count || 0,
        totalUnpaidAmount:
          (salaryObligationsAgg[0]?.totalPayablePaise || 0) / 100,
      },
      carryForwardDriftAlerts: {
        count: carryForwardDriftCount || 0,
      },
    };
  }

  /**
   * Branch-by-branch financial performance comparison matrix.
   * If branchId is passed (e.g. branch-scoped user), returns only that authorized branch.
   * If branchId is omitted (org-wide Owner), computes side-by-side performance across all active branches.
   */
  static async getBranchPerformance(
    organizationId,
    branchId,
    startDateStr,
    endDateStr,
    options = {},
  ) {
    const orgId = new mongoose.Types.ObjectId(organizationId);

    let branches = [];
    if (branchId && branchId !== "all") {
      const b = await Branch.findOne({
        _id: new mongoose.Types.ObjectId(branchId),
        organizationId: orgId,
        isActive: true,
      }).lean();
      if (!b) throw new AppError("Branch not found", 404);
      branches = [b];
    } else {
      branches = await Branch.find({ organizationId: orgId, isActive: true })
        .sort({ name: 1 })
        .lean();
    }

    const branchResults = await Promise.all(
      branches.map(async (branch) => {
        const profit = await FinanceService.getOperatingProfit(
          organizationId,
          branch._id.toString(),
          startDateStr,
          endDateStr,
        );

        const alerts = await FinanceService.getFinancialAlertsAndObligations(
          organizationId,
          branch._id.toString(),
        );

        return {
          branchId: branch._id.toString(),
          branchName: branch.name,
          branchCode: branch.code || "",
          timezone: branch.timezone || "Asia/Kolkata",
          grossRevenue: profit.grossRevenue,
          refunds: profit.refunds,
          netRevenue: profit.netRevenue,
          invoiceCount: profit.invoiceCount || 0,
          revenueStreams: profit.revenueStreams,
          collections: profit.collections,
          operatingExpenses: profit.operatingExpenses.total,
          finalizedGrossPayroll:
            profit.workforceCosts?.finalizedGrossPayroll || 0,
          actualDisbursedPayroll:
            profit.workforceCosts?.actualDisbursedPayroll || 0,
          operatingResult:
            profit.operatingResult ?? profit.operatingProfit ?? 0,
          operatingMarginPercentage: profit.operatingMarginPercentage,
          unreconciledClosuresCount: alerts.unreconciledClosures.count,
          pendingExpenseApprovalsCount: alerts.pendingExpenseApprovals.count,
        };
      }),
    );

    let totalGrossPaise = 0;
    let totalRefundsPaise = 0;
    let totalNetPaise = 0;
    let totalInvoices = 0;
    let totalCollectedPaise = 0;
    let totalExpensesPaise = 0;
    let totalPayrollPaise = 0;
    let totalDisbursedPayrollPaise = 0;
    let totalOperatingResultPaise = 0;

    for (const br of branchResults) {
      totalGrossPaise += Math.round(br.grossRevenue * 100);
      totalRefundsPaise += Math.round(br.refunds * 100);
      totalNetPaise += Math.round(br.netRevenue * 100);
      totalInvoices += br.invoiceCount;
      totalCollectedPaise += Math.round(br.collections.totalCollected * 100);
      totalExpensesPaise += Math.round(br.operatingExpenses * 100);
      totalPayrollPaise += Math.round(br.finalizedGrossPayroll * 100);
      totalDisbursedPayrollPaise += Math.round(br.actualDisbursedPayroll * 100);
      totalOperatingResultPaise += Math.round(br.operatingResult * 100);
    }

    const consolidatedNet = totalNetPaise / 100;
    const consolidatedMargin =
      consolidatedNet > 0
        ? Number(((totalOperatingResultPaise / totalNetPaise) * 100).toFixed(2))
        : 0;

    const consolidated = {
      grossRevenue: totalGrossPaise / 100,
      refunds: totalRefundsPaise / 100,
      netRevenue: consolidatedNet,
      invoiceCount: totalInvoices,
      totalCollected: totalCollectedPaise / 100,
      operatingExpenses: totalExpensesPaise / 100,
      finalizedGrossPayroll: totalPayrollPaise / 100,
      actualDisbursedPayroll: totalDisbursedPayrollPaise / 100,
      operatingResult: totalOperatingResultPaise / 100,
      operatingMarginPercentage: consolidatedMargin,
    };

    const total = branchResults.length;
    const limit = Math.min(100, Math.max(1, Number(options.limit) || 20));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, Number(options.page) || 1));
    const startIdx = (page - 1) * limit;
    const paginatedBranches = branchResults.slice(startIdx, startIdx + limit);

    return {
      period: { startDate: startDateStr, endDate: endDateStr },
      branches: paginatedBranches,
      consolidated,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  /**
   * Search unified financial transactions across Payments, Refunds, Expenses, Petty Cash, Payroll, and Supplier Payments.
   * Guarantees deterministic global sorting and real server-side pagination with accurate totals.
   */
  static async getTransactions(organizationId, branchId, query = {}) {
    const orgId = new mongoose.Types.ObjectId(organizationId);
    const branchFilter =
      branchId && branchId !== "all"
        ? { branchId: new mongoose.Types.ObjectId(branchId) }
        : {};

    let dateMatch = {};
    if (query.startDate || query.endDate) {
      const start = query.startDate || "2020-01-01";
      const end = query.endDate || "2099-12-31";
      const { startUtc } = FinanceService.getBranchDayBounds(
        start,
        "Asia/Kolkata",
      );
      const { endUtc } = FinanceService.getBranchDayBounds(end, "Asia/Kolkata");
      dateMatch = { $gte: startUtc, $lte: endUtc };
    }

    const paymentDateMatch = Object.keys(dateMatch).length
      ? { paymentDate: dateMatch }
      : {};
    const expenseDateMatch = Object.keys(dateMatch).length
      ? { expenseDate: dateMatch }
      : {};
    const pettyCashDateMatch = Object.keys(dateMatch).length
      ? { transactionDate: dateMatch }
      : {};
    const payrollDateMatch = Object.keys(dateMatch).length
      ? { paymentDate: dateMatch }
      : {};
    const supplierDateMatch = Object.keys(dateMatch).length
      ? { paymentDate: dateMatch }
      : {};

    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const unifiedMatchFilters = [];
    if (query.type && query.type !== "all") {
      unifiedMatchFilters.push({ sourceType: query.type });
    }
    if (query.method && query.method !== "all") {
      unifiedMatchFilters.push({ method: query.method });
    }
    if (query.minAmount !== undefined && query.minAmount !== null) {
      unifiedMatchFilters.push({ amount: { $gte: Number(query.minAmount) } });
    }
    if (query.maxAmount !== undefined && query.maxAmount !== null) {
      unifiedMatchFilters.push({ amount: { $lte: Number(query.maxAmount) } });
    }
    if (query.search && query.search.trim()) {
      const regex = new RegExp(query.search.trim(), "i");
      unifiedMatchFilters.push({
        $or: [
          { referenceNumber: regex },
          { description: regex },
          { category: regex },
        ],
      });
    }

    const postFilterStage = unifiedMatchFilters.length
      ? [{ $match: { $and: unifiedMatchFilters } }]
      : [];

    const pipeline = [
      {
        $match: {
          organizationId: orgId,
          ...branchFilter,
          status: "completed",
          isDeleted: false,
          ...paymentDateMatch,
        },
      },
      {
        $project: {
          _id: 1,
          sourceType: {
            $cond: [
              { $eq: ["$type", "refund"] },
              "customer_refund",
              "customer_payment",
            ],
          },
          sourceId: "$_id",
          organizationId: 1,
          branchId: 1,
          eventDate: "$paymentDate",
          amount: { $abs: "$amount" },
          amountPaise: {
            $round: [{ $multiply: [{ $abs: "$amount" }, 100] }, 0],
          },
          direction: {
            $cond: [{ $eq: ["$type", "refund"] }, "outflow", "inflow"],
          },
          method: "$method",
          category: {
            $cond: [{ $eq: ["$type", "refund"] }, "Refund", "POS Collection"],
          },
          referenceNumber: "$paymentNumber",
          description: { $ifNull: ["$referenceNote", "Customer Payment"] },
          status: "$status",
          sourceReferenceId: "$invoiceId",
          sourceModel: { $literal: "Payment" },
        },
      },
      {
        $unionWith: {
          coll: "expenses",
          pipeline: [
            {
              $match: {
                organizationId: orgId,
                ...branchFilter,
                isDeleted: false,
                ...expenseDateMatch,
              },
            },
            {
              $project: {
                _id: 1,
                sourceType: { $literal: "expense" },
                sourceId: "$_id",
                organizationId: 1,
                branchId: 1,
                eventDate: "$expenseDate",
                amount: "$amount",
                amountPaise: { $round: [{ $multiply: ["$amount", 100] }, 0] },
                direction: { $literal: "outflow" },
                method: "$paymentMethod",
                category: "$category",
                referenceNumber: "$expenseCode",
                description: {
                  $concat: [
                    "Payee: ",
                    { $ifNull: ["$payeeName", ""] },
                    " - ",
                    { $ifNull: ["$description", ""] },
                  ],
                },
                status: "$approvalStatus",
                sourceReferenceId: "$_id",
                sourceModel: { $literal: "Expense" },
              },
            },
          ],
        },
      },
      {
        $unionWith: {
          coll: "pettycashtransactions",
          pipeline: [
            {
              $match: {
                organizationId: orgId,
                ...branchFilter,
                ...pettyCashDateMatch,
              },
            },
            {
              $project: {
                _id: 1,
                sourceType: { $literal: "petty_cash" },
                sourceId: "$_id",
                organizationId: 1,
                branchId: 1,
                eventDate: "$transactionDate",
                amount: "$amount",
                amountPaise: { $round: [{ $multiply: ["$amount", 100] }, 0] },
                direction: {
                  $cond: [
                    {
                      $in: [
                        "$type",
                        ["replenishment", "payout_reversal", "opening_balance"],
                      ],
                    },
                    "inflow",
                    "outflow",
                  ],
                },
                method: { $literal: "cash" },
                category: "$type",
                referenceNumber: "$transactionNumber",
                description: {
                  $ifNull: ["$description", "Petty Cash Movement"],
                },
                status: { $literal: "completed" },
                sourceReferenceId: "$linkedExpenseId",
                sourceModel: { $literal: "PettyCashTransaction" },
              },
            },
          ],
        },
      },
      {
        $unionWith: {
          coll: "payrollpayments",
          pipeline: [
            {
              $match: {
                organizationId: orgId,
                ...branchFilter,
                ...payrollDateMatch,
              },
            },
            {
              $project: {
                _id: 1,
                sourceType: { $literal: "payroll_payment" },
                sourceId: "$_id",
                organizationId: 1,
                branchId: 1,
                eventDate: "$paymentDate",
                amount: { $divide: ["$amountInPaise", 100] },
                amountPaise: "$amountInPaise",
                direction: { $literal: "outflow" },
                method: "$paymentMethod",
                category: { $literal: "Payroll" },
                referenceNumber: "$paymentReference",
                description: { $literal: "Staff Salary Disbursement" },
                status: "$status",
                sourceReferenceId: "$payrollRecordId",
                sourceModel: { $literal: "PayrollPayment" },
              },
            },
          ],
        },
      },
      {
        $unionWith: {
          coll: "supplierpayments",
          pipeline: [
            {
              $match: {
                organizationId: orgId,
                ...branchFilter,
                ...supplierDateMatch,
              },
            },
            {
              $project: {
                _id: 1,
                sourceType: { $literal: "supplier_payment" },
                sourceId: "$_id",
                organizationId: 1,
                branchId: 1,
                eventDate: "$paymentDate",
                amount: "$amount",
                amountPaise: { $round: [{ $multiply: ["$amount", 100] }, 0] },
                direction: { $literal: "outflow" },
                method: "$paymentMethod",
                category: { $literal: "Supplier" },
                referenceNumber: "$paymentNumber",
                description: {
                  $ifNull: ["$referenceNote", "Supplier Bill Settlement"],
                },
                status: { $literal: "completed" },
                sourceReferenceId: "$supplierInvoiceId",
                sourceModel: { $literal: "SupplierPayment" },
              },
            },
          ],
        },
      },
      ...postFilterStage,
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                totalCount: { $sum: 1 },
                totalInflowPaise: {
                  $sum: {
                    $cond: [
                      { $eq: ["$direction", "inflow"] },
                      "$amountPaise",
                      0,
                    ],
                  },
                },
                totalOutflowPaise: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $eq: ["$direction", "outflow"] },
                          {
                            $not: [
                              {
                                $and: [
                                  {
                                    $in: [
                                      "$sourceType",
                                      ["expense", "supplier_payment"],
                                    ],
                                  },
                                  { $eq: ["$method", "petty_cash"] },
                                ],
                              },
                            ],
                          },
                        ],
                      },
                      "$amountPaise",
                      0,
                    ],
                  },
                },
              },
            },
          ],
          data: [
            { $sort: { eventDate: -1, sourceType: -1, _id: -1 } },
            { $skip: skip },
            { $limit: limit },
            {
              $lookup: {
                from: "branches",
                localField: "branchId",
                foreignField: "_id",
                as: "branchDoc",
              },
            },
            {
              $unwind: {
                path: "$branchDoc",
                preserveNullAndEmptyArrays: true,
              },
            },
            {
              $project: {
                _id: 0,
                id: { $toString: "$_id" },
                sourceType: 1,
                sourceId: { $toString: "$sourceId" },
                branchId: { $toString: "$branchId" },
                branchName: { $ifNull: ["$branchDoc.name", "Unknown Branch"] },
                eventDate: 1,
                amount: 1,
                direction: 1,
                method: 1,
                category: 1,
                referenceNumber: 1,
                description: 1,
                status: 1,
                sourceReferenceId: { $toString: "$sourceReferenceId" },
                sourceModel: 1,
              },
            },
          ],
        },
      },
    ];

    const results = await Payment.aggregate(pipeline);
    const facetTotals = results[0]?.totals[0] || {
      totalCount: 0,
      totalInflowPaise: 0,
      totalOutflowPaise: 0,
    };
    const items = results[0]?.data || [];

    const totalCount = facetTotals.totalCount;
    const totalInflow = facetTotals.totalInflowPaise / 100;
    const totalOutflow = facetTotals.totalOutflowPaise / 100;
    const netCashFlow =
      (facetTotals.totalInflowPaise - facetTotals.totalOutflowPaise) / 100;

    return {
      items,
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages: Math.ceil(totalCount / limit) || 1,
      },
      summary: {
        totalInflow,
        totalOutflow,
        netCashFlow,
      },
    };
  }

  /**
   * Consolidated financial audit history.
   * Aggregates day closure submissions/approvals, expense approvals/rejections, and petty cash operations.
   */
  static async getAuditHistory(organizationId, branchId, query = {}) {
    const orgId = new mongoose.Types.ObjectId(organizationId);
    const branchFilter =
      branchId && branchId !== "all"
        ? { branchId: new mongoose.Types.ObjectId(branchId) }
        : {};

    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    let dateMatch = {};
    if (query.startDate || query.endDate) {
      const start = query.startDate || "2020-01-01";
      const end = query.endDate || "2099-12-31";
      const { startUtc } = FinanceService.getBranchDayBounds(
        start,
        "Asia/Kolkata",
      );
      const { endUtc } = FinanceService.getBranchDayBounds(end, "Asia/Kolkata");
      dateMatch = { $gte: startUtc, $lte: endUtc };
    }

    const closureMatch = Object.keys(dateMatch).length
      ? { createdAt: dateMatch }
      : {};
    const expenseMatch = Object.keys(dateMatch).length
      ? { updatedAt: dateMatch }
      : {};
    const pettyCashMatch = Object.keys(dateMatch).length
      ? { transactionDate: dateMatch }
      : {};

    // 1. Fetch Day Closure events
    const closures = await DayClosure.find({
      organizationId: orgId,
      ...branchFilter,
      ...closureMatch,
    })
      .populate("submittedBy", "name email")
      .populate("approvedBy", "name email")
      .populate("branchId", "name")
      .lean();

    const closureEvents = closures.map((c) => ({
      id: c._id.toString(),
      entityType: "day_closure",
      action: c.status === "approved" ? "approved" : "submitted",
      timestamp: c.approvedAt || c.submittedAt || c.createdAt,
      actorName:
        c.status === "approved"
          ? c.approvedBy?.name || "Manager"
          : c.submittedBy?.name || "Cashier",
      actorEmail:
        c.status === "approved"
          ? c.approvedBy?.email || ""
          : c.submittedBy?.email || "",
      branchName: c.branchId?.name || "Branch",
      referenceNumber: `CLOSURE-${c.businessDate}`,
      amount: Math.abs(c.discrepancy?.totalDelta || 0),
      noteOrReason:
        c.managerNotes ||
        c.discrepancy?.reason ||
        `Closure result: ${c.reconciliationResult}`,
      details: {
        businessDate: c.businessDate,
        status: c.status,
        previousState: c.status === "approved" ? "submitted" : "unsubmitted",
        newState: c.status,
        reconciliationResult: c.reconciliationResult,
        totalDelta: c.discrepancy?.totalDelta || 0,
      },
    }));

    // 2. Fetch Expense events (approvals, rejections, deletions)
    const expenses = await Expense.find({
      organizationId: orgId,
      ...branchFilter,
      approvalStatus: { $in: ["approved", "rejected"] },
      ...expenseMatch,
    })
      .populate("approvedBy", "name email")
      .populate("rejectedBy", "name email")
      .populate("branchId", "name")
      .lean();

    const expenseEvents = expenses.map((e) => ({
      id: e._id.toString(),
      entityType: "expense",
      action: e.approvalStatus === "approved" ? "approved" : "rejected",
      timestamp: e.approvedAt || e.rejectedAt || e.updatedAt,
      actorName:
        e.approvalStatus === "approved"
          ? e.approvedBy?.name || "Approver"
          : e.rejectedBy?.name || "Approver",
      actorEmail:
        e.approvalStatus === "approved"
          ? e.approvedBy?.email || ""
          : e.rejectedBy?.email || "",
      branchName: e.branchId?.name || "Branch",
      referenceNumber: e.expenseCode,
      amount: e.amount,
      noteOrReason:
        e.rejectionReason || e.description || `Expense ${e.category}`,
      details: {
        category: e.category,
        paymentMethod: e.paymentMethod,
        approvalStatus: e.approvalStatus,
        previousState: "pending_approval",
        newState: e.approvalStatus,
      },
    }));

    // 3. Fetch Petty Cash transactions (replenishments, reversals)
    const pettyCash = await PettyCashTransaction.find({
      organizationId: orgId,
      ...branchFilter,
      type: { $in: ["replenishment", "payout_reversal"] },
      ...pettyCashMatch,
    })
      .populate("recordedBy", "name email")
      .populate("branchId", "name")
      .lean();

    const pettyCashEvents = pettyCash.map((p) => ({
      id: p._id.toString(),
      entityType: "petty_cash",
      action: p.type === "replenishment" ? "replenished" : "recovered",
      timestamp: p.transactionDate || p.createdAt,
      actorName: p.recordedBy?.name || "User",
      actorEmail: p.recordedBy?.email || "",
      branchName: p.branchId?.name || "Branch",
      referenceNumber: p.transactionNumber,
      amount: p.amount,
      noteOrReason: p.description || `Petty Cash ${p.type}`,
      details: {
        type: p.type,
        previousState: "in_drawer",
        newState: p.type === "replenishment" ? "replenished" : "recovered",
      },
    }));

    // 4. Fetch Main Cash Register Movements
    const movementMatch = Object.keys(dateMatch).length
      ? { movedAt: dateMatch }
      : {};
    const cashMovements = await CashRegisterMovement.find({
      organizationId: orgId,
      ...branchFilter,
      ...movementMatch,
    })
      .populate("createdBy", "name email")
      .populate("branchId", "name")
      .lean();

    const cashMovementEvents = cashMovements.map((m) => ({
      id: m._id.toString(),
      entityType: "cash_movement",
      action: m.type,
      timestamp: m.movedAt || m.createdAt,
      actorName: m.createdBy?.name || "Staff",
      actorEmail: m.createdBy?.email || "",
      branchName: m.branchId?.name || "Branch",
      referenceNumber: m.referenceNumber || `MOVE-${m.businessDate}`,
      amount: (m.amountPaise || 0) / 100,
      noteOrReason: `${m.destination}: ${m.reason}`,
      details: {
        businessDate: m.businessDate,
        type: m.type,
        amountPaise: m.amountPaise,
        destination: m.destination,
        receiverConfirmation: m.receiverConfirmation,
      },
    }));

    // Filter by entityType if requested
    let allEvents = [
      ...closureEvents,
      ...cashMovementEvents,
      ...expenseEvents,
      ...pettyCashEvents,
    ];
    if (query.entityType && query.entityType !== "all") {
      allEvents = allEvents.filter((ev) => ev.entityType === query.entityType);
    }

    // Deterministic sort: timestamp desc, id desc
    allEvents.sort((a, b) => {
      const diff =
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    });

    const total = allEvents.length;
    const paginatedEvents = allEvents.slice(skip, skip + limit);

    return {
      items: paginatedEvents,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Financial Summary Reports and CSV Generation.
   */
  static async getFinancialReports(organizationId, branchId, query = {}) {
    const { reportType, startDate, endDate, format } = query;

    let reportData = null;
    let filename = `${reportType}-${startDate}-${endDate}`;

    if (reportType === "pnl_statement") {
      reportData = await FinanceService.getOperatingProfit(
        organizationId,
        branchId,
        startDate,
        endDate,
      );
      filename += ".pnl";
    } else if (reportType === "tender_reconciliation") {
      const closures = await DayClosure.find({
        organizationId,
        ...(branchId && branchId !== "all"
          ? { branchId: new mongoose.Types.ObjectId(branchId) }
          : {}),
        businessDate: { $gte: startDate, $lte: endDate },
      })
        .populate("branchId", "name")
        .sort({ businessDate: -1 })
        .lean();

      reportData = closures.map((c) => ({
        businessDate: c.businessDate,
        branchName: c.branchId?.name || "Branch",
        systemCash: c.systemTotals.cash,
        physicalCash: c.physicalCounts.cash,
        cashDelta: c.discrepancy.cashDelta,
        systemCard: c.systemTotals.card,
        physicalCard: c.physicalCounts.card,
        cardDelta: c.discrepancy.cardDelta,
        systemUpi: c.systemTotals.upi,
        physicalUpi: c.physicalCounts.upi,
        upiDelta: c.discrepancy.upiDelta,
        totalDelta: c.discrepancy.totalDelta,
        reconciliationResult: c.reconciliationResult,
        status: c.status,
        reason: c.discrepancy.reason || "",
      }));
    } else if (reportType === "expense_breakdown") {
      const branch =
        branchId && branchId !== "all"
          ? await Branch.findById(branchId).lean()
          : null;
      const timezone = branch?.timezone || "Asia/Kolkata";
      const { startUtc } = FinanceService.getBranchDayBounds(startDate, timezone);
      const { endUtc } = FinanceService.getBranchDayBounds(endDate, timezone);

      const expenses = await Expense.find({
        organizationId,
        ...(branchId && branchId !== "all"
          ? { branchId: new mongoose.Types.ObjectId(branchId) }
          : {}),
        approvalStatus: "approved",
        isDeleted: false,
        $nor: [
          {
            sourceType: "procurement_invoice",
            category: {
              $in: [
                "supplies",
                "inventory_purchase",
                "inventory",
                "stock",
                "retail_products",
                "salon_consumables",
              ],
            },
          },
          { sourceType: "procurement_payment" },
        ],
        expenseDate: {
          $gte: startUtc,
          $lte: endUtc,
        },
      })
        .populate("branchId", "name")
        .sort({ expenseDate: -1 })
        .lean();

      reportData = expenses.map((e) => ({
        expenseCode: e.expenseCode,
        branchName: e.branchId?.name || "Branch",
        expenseDate: e.expenseDate.toISOString().slice(0, 10),
        category: e.category,
        amount: e.amount,
        paymentMethod: e.paymentMethod,
        payeeName: e.payeeName,
        description: e.description,
      }));
    } else if (reportType === "revenue_streams") {
      const profit = await FinanceService.getOperatingProfit(
        organizationId,
        branchId,
        startDate,
        endDate,
      );
      reportData = {
        period: profit.period,
        revenueStreams: profit.revenueStreams,
        collections: profit.collections,
        refunds: profit.refunds,
        netRevenue: profit.netRevenue,
      };
    }

    if (format === "csv") {
      let csvContent = "";
      if (Array.isArray(reportData) && reportData.length > 0) {
        const headers = Object.keys(reportData[0]);
        csvContent =
          headers.join(",") +
          "\n" +
          reportData
            .map((row) =>
              headers
                .map((h) => {
                  const val =
                    row[h] !== undefined && row[h] !== null
                      ? String(row[h])
                      : "";
                  return `"${val.replace(/"/g, '""')}"`;
                })
                .join(","),
            )
            .join("\n");
      } else if (reportData && typeof reportData === "object") {
        // Flat key-value dump for nested summary objects
        csvContent = "Metric,Value\n";
        for (const [k, v] of Object.entries(reportData)) {
          if (typeof v === "object" && v !== null) {
            for (const [subK, subV] of Object.entries(v)) {
              csvContent += `"${k}.${subK}","${String(subV)}"\n`;
            }
          } else {
            csvContent += `"${k}","${String(v)}"\n`;
          }
        }
      }

      return {
        format: "csv",
        filename: `${filename}.csv`,
        data: csvContent,
      };
    }

    return {
      format: "json",
      filename: `${filename}.json`,
      data: reportData,
    };
  }
}
