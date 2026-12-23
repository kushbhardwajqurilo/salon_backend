import mongoose from "mongoose";
import { Staff } from "../../models/staff/staff.model.js";
import { LeavePolicy } from "../../models/leavePolicies/leavePolicy.model.js";
import { LeaveBalance } from "../../models/leavePolicies/leaveBalance.model.js";
import { LeaveBalanceLedger } from "../../models/leavePolicies/leaveBalanceLedger.model.js";
import { AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";
import { AuditLogService } from "../audit/auditLog.service.js";
import { LeaveEntitlementService } from "./leaveEntitlement.service.js";
import { runInTransaction, isTransactionSupported } from "../../utils/transaction.js";
import { PERMISSION_ALIASES } from "../../config/permissions.js";
import { AppError } from "../../utils/errors.js";

function userHasLeaveManagePermission(user) {
  if (!user) return false;
  if (user.hasOrgWideAccess === true) return true;
  if (user.role === "superadmin" || user.role === "owner") return true;
  const permissions = Array.isArray(user.permissions) ? user.permissions : [];
  const candidates = PERMISSION_ALIASES["employees.leaves.manage"] || [
    "employees.leaves.manage",
  ];
  return candidates.some((perm) => permissions.includes(perm));
}

function normalizeBranchId(branchId) {
  if (!branchId || branchId === "all") return null;
  return mongoose.Types.ObjectId.isValid(branchId) ? branchId : null;
}

function roundDays(value) {
  return Number(Number(value || 0).toFixed(2));
}

export class LeaveBalanceService {
  constructor(deps = {}) {
    this.entitlementService = deps.entitlementService || new LeaveEntitlementService();
    this.auditLogService = deps.auditLogService || new AuditLogService();
  }

  async executeTx(operation) {
    return runInTransaction(operation, { requireTransaction: isTransactionSupported() });
  }

  async assertStaffReadable({ organizationId, staffId, user }) {
    const staff = await Staff.findOne({
      _id: staffId,
      organizationId,
      isDeleted: { $ne: true },
    })
      .select("_id name staffCode userId status")
      .lean();

    if (!staff) {
      throw new AppError("Staff member not found", 404);
    }

    const canManage = userHasLeaveManagePermission(user);
    const isSelf =
      staff.userId && user?.id && staff.userId.toString() === user.id.toString();

    if (!canManage && !isSelf) {
      throw new AppError(
        "Access denied. You can only view your own leave balances.",
        403
      );
    }

    return staff;
  }

  formatBalanceDTO({ policy, balance, staffId, periodYear }) {
    const isPaid = Boolean(policy?.isPaid);
    const annualEntitlement = isPaid ? Number(policy?.annualEntitlement || 0) : 0;

    if (balance) {
      const openingBalance = roundDays(balance.openingBalance);
      const credits = roundDays(balance.credits);
      const debits = roundDays(balance.debits);
      const adjustments = roundDays(balance.adjustments);
      const availableBalance = roundDays(balance.availableBalance);
      return {
        id: balance._id ? balance._id.toString() : null,
        staffId: staffId.toString(),
        leavePolicyId: policy._id.toString(),
        policyCode: policy.code,
        policyName: policy.name,
        isPaid,
        isPolicyActive: Boolean(policy.isActive),
        allowNegativeBalance: Boolean(policy.allowNegativeBalance),
        annualEntitlement,
        periodYear,
        openingBalance,
        credits,
        debits,
        adjustments,
        availableBalance,
        takenDays: debits,
        totalAllocated: roundDays(openingBalance + credits + adjustments),
        isProjected: false,
        updatedAt: balance.updatedAt ? new Date(balance.updatedAt).toISOString() : null,
      };
    }

    // Read-only projection for untouched policies (no DB writes on GET)
    return {
      id: null,
      staffId: staffId.toString(),
      leavePolicyId: policy._id.toString(),
      policyCode: policy.code,
      policyName: policy.name,
      isPaid,
      isPolicyActive: Boolean(policy.isActive),
      allowNegativeBalance: Boolean(policy.allowNegativeBalance),
      annualEntitlement,
      periodYear,
      openingBalance: annualEntitlement,
      credits: 0,
      debits: 0,
      adjustments: 0,
      availableBalance: annualEntitlement,
      takenDays: 0,
      totalAllocated: annualEntitlement,
      isProjected: true,
      updatedAt: null,
    };
  }

  formatLedgerDTO(doc) {
    const policy =
      doc.leavePolicyId && typeof doc.leavePolicyId === "object"
        ? doc.leavePolicyId
        : null;
    const leave =
      doc.leaveId && typeof doc.leaveId === "object" ? doc.leaveId : null;
    const actor =
      doc.actorId && typeof doc.actorId === "object" ? doc.actorId : null;

    return {
      id: doc._id.toString(),
      staffId: doc.staffId.toString(),
      leavePolicyId: policy?._id
        ? policy._id.toString()
        : doc.leavePolicyId?.toString() || null,
      policyCode: policy?.code || null,
      policyName: policy?.name || null,
      leaveId: leave?._id ? leave._id.toString() : doc.leaveId?.toString() || null,
      leaveCode: leave?.leaveCode || null,
      leaveStatus: leave?.status || null,
      periodYear: doc.periodYear,
      entryType: doc.entryType,
      deltaDays: roundDays(doc.deltaDays),
      balanceAfter: roundDays(doc.balanceAfter),
      reason: doc.reason ?? null,
      actorId: actor?._id ? actor._id.toString() : doc.actorId?.toString() || null,
      actorName: actor?.name || actor?.email || null,
      createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    };
  }

  /**
   * Read-only staff leave balance summary for a given year.
   * Never mutates the database for untouched policies; returns projected values instead.
   */
  async getStaffBalances({
    organizationId,
    staffId,
    branchId = null,
    year = new Date().getUTCFullYear(),
    user,
  }) {
    const staff = await this.assertStaffReadable({ organizationId, staffId, user });
    const periodYear = Number(year);
    const validBranchId = normalizeBranchId(branchId);
    const branchFilter = validBranchId ? { $in: [validBranchId, null] } : null;

    const [activePolicies, existingBalances] = await Promise.all([
      LeavePolicy.find({
        organizationId,
        isActive: true,
        branchId: branchFilter,
      })
        .sort({ code: 1, branchId: -1 })
        .lean(),
      LeaveBalance.find({
        organizationId,
        staffId: staff._id,
        periodYear,
      }).lean(),
    ]);

    // Resolve policy precedence: branch-specific overrides org-wide policy with same code
    const policyByCode = new Map();
    for (const p of activePolicies) {
      const key = (p.code || "").toUpperCase();
      const existing = policyByCode.get(key);
      if (!existing) {
        policyByCode.set(key, p);
      } else if (!existing.branchId && p.branchId && validBranchId && p.branchId.toString() === validBranchId.toString()) {
        policyByCode.set(key, p);
      }
    }

    const balanceByPolicyId = new Map(
      existingBalances.map((b) => [b.leavePolicyId.toString(), b])
    );

    const includedPolicyIds = new Set();
    const balances = [];

    for (const policy of policyByCode.values()) {
      const pid = policy._id.toString();
      includedPolicyIds.add(pid);
      balances.push(
        this.formatBalanceDTO({
          policy,
          balance: balanceByPolicyId.get(pid) || null,
          staffId: staff._id,
          periodYear,
        })
      );
    }

    // Preserve historical balances for deactivated/other-branch policies
    const extraPolicyIds = existingBalances
      .map((b) => b.leavePolicyId.toString())
      .filter((pid) => !includedPolicyIds.has(pid));

    if (extraPolicyIds.length > 0) {
      const extraPolicies = await LeavePolicy.find({
        _id: { $in: extraPolicyIds },
        organizationId,
      }).lean();
      const extraPolicyMap = new Map(extraPolicies.map((p) => [p._id.toString(), p]));
      for (const b of existingBalances) {
        const pid = b.leavePolicyId.toString();
        if (includedPolicyIds.has(pid)) continue;
        const policy = extraPolicyMap.get(pid);
        if (!policy) continue;
        balances.push(
          this.formatBalanceDTO({
            policy,
            balance: b,
            staffId: staff._id,
            periodYear,
          })
        );
      }
    }

    balances.sort((a, b) => a.policyCode.localeCompare(b.policyCode));

    const totals = balances.reduce(
      (acc, item) => {
        if (item.isPaid) {
          acc.paidAvailable = roundDays(acc.paidAvailable + item.availableBalance);
          acc.paidTaken = roundDays(acc.paidTaken + item.takenDays);
          acc.paidAllocated = roundDays(acc.paidAllocated + item.totalAllocated);
        }
        return acc;
      },
      { paidAvailable: 0, paidTaken: 0, paidAllocated: 0 }
    );

    return {
      staff: {
        id: staff._id.toString(),
        name: staff.name,
        staffCode: staff.staffCode,
      },
      periodYear,
      totals,
      balances,
    };
  }

  /**
   * Immutable leave balance ledger history for a staff member.
   */
  async getStaffBalanceLedger({
    organizationId,
    staffId,
    year = null,
    leavePolicyId = null,
    limit = 50,
    user,
  }) {
    const staff = await this.assertStaffReadable({ organizationId, staffId, user });
    const filter = { organizationId, staffId: staff._id };
    if (year !== null && year !== undefined && year !== "") {
      filter.periodYear = Number(year);
    }
    if (leavePolicyId) {
      filter.leavePolicyId = leavePolicyId;
    }

    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));

    const docs = await LeaveBalanceLedger.find(filter)
      .sort({ createdAt: -1 })
      .limit(safeLimit)
      .populate("leavePolicyId", "code name isPaid")
      .populate("leaveId", "leaveCode startDate endDate status")
      .populate("actorId", "name email")
      .lean();

    return {
      staff: {
        id: staff._id.toString(),
        name: staff.name,
        staffCode: staff.staffCode,
      },
      entries: docs.map((d) => this.formatLedgerDTO(d)),
    };
  }

  /**
   * Transactional, idempotent manual leave balance adjustment.
   * Updates LeaveBalance snapshot and appends an immutable LeaveBalanceLedger row atomically.
   */
  async adjustStaffBalance({
    organizationId,
    staffId,
    leavePolicyId,
    periodYear,
    deltaDays,
    reason,
    idempotencyKey,
    actorId,
  }) {
    const numericDelta = roundDays(deltaDays);
    if (!Number.isFinite(numericDelta) || numericDelta === 0) {
      throw new AppError("Adjustment deltaDays must be a non-zero number", 400);
    }
    const trimmedReason = typeof reason === "string" ? reason.trim() : "";
    if (!trimmedReason) {
      throw new AppError("A reason is required for manual leave balance adjustments", 400);
    }
    const trimmedKey = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
    if (!trimmedKey) {
      throw new AppError("idempotencyKey is required for leave balance adjustments", 400);
    }

    const [staff, policy] = await Promise.all([
      Staff.findOne({ _id: staffId, organizationId, isDeleted: { $ne: true } })
        .select("_id name staffCode")
        .lean(),
      LeavePolicy.findOne({ _id: leavePolicyId, organizationId }).lean(),
    ]);

    if (!staff) {
      throw new AppError("Staff member not found", 404);
    }
    if (!policy) {
      throw new AppError("Leave policy not found", 404);
    }

    try {
      return await this.executeTx(async (session) => {
        const existingLedger = await LeaveBalanceLedger.findOne({
          organizationId,
          idempotencyKey: trimmedKey,
        })
          .session(session)
          .lean();

        if (existingLedger) {
          const currentBalance = await LeaveBalance.findOne({
            organizationId,
            staffId: staff._id,
            leavePolicyId: policy._id,
            periodYear: existingLedger.periodYear,
          })
            .session(session)
            .lean();

          return {
            duplicate: true,
            balance: this.formatBalanceDTO({
              policy,
              balance: currentBalance,
              staffId: staff._id,
              periodYear: existingLedger.periodYear,
            }),
            entry: this.formatLedgerDTO({
              ...existingLedger,
              leavePolicyId: policy,
            }),
          };
        }

        const balance = await this.entitlementService.getOrCreateBalance({
          organizationId,
          staffId: staff._id,
          policy,
          periodYear: Number(periodYear),
          actorId,
          session,
        });

        const newAvailable = roundDays(balance.availableBalance + numericDelta);
        if (newAvailable < 0 && !policy.allowNegativeBalance) {
          throw new AppError(
            `Adjustment would make available balance negative (${newAvailable} days), which is not permitted under policy '${policy.name}'`,
            400
          );
        }

        balance.adjustments = roundDays(balance.adjustments + numericDelta);
        balance.availableBalance = newAvailable;
        await balance.save({ session });

        const [ledgerDoc] = await LeaveBalanceLedger.create(
          [
            {
              organizationId,
              staffId: staff._id,
              leavePolicyId: policy._id,
              leaveId: null,
              periodYear: Number(periodYear),
              entryType: "adjustment",
              deltaDays: numericDelta,
              balanceAfter: newAvailable,
              idempotencyKey: trimmedKey,
              reason: trimmedReason,
              actorId,
            },
          ],
          { session }
        );

        await this.auditLogService.createAuditLog(
          {
            entityType: "LeaveBalance",
            entityId: balance._id,
            action: AUDIT_ACTIONS.LEAVE_BALANCE_ADJUSTED,
            description: `Adjusted ${policy.code} balance for ${staff.name} by ${numericDelta > 0 ? `+${numericDelta}` : numericDelta} day(s)`,
            metadata: {
              staffId: staff._id.toString(),
              leavePolicyId: policy._id.toString(),
              policyCode: policy.code,
              periodYear: Number(periodYear),
              deltaDays: numericDelta,
              balanceAfter: newAvailable,
              reason: trimmedReason,
              idempotencyKey: trimmedKey,
            },
            actorId,
          },
          organizationId,
          actorId,
          session
        );

        return {
          duplicate: false,
          balance: this.formatBalanceDTO({
            policy,
            balance,
            staffId: staff._id,
            periodYear: Number(periodYear),
          }),
          entry: this.formatLedgerDTO({
            ...ledgerDoc.toObject(),
            leavePolicyId: policy,
          }),
        };
      });
    } catch (error) {
      if (error?.code === 11000) {
        const existingLedger = await LeaveBalanceLedger.findOne({
          organizationId,
          idempotencyKey: trimmedKey,
        }).lean();
        if (existingLedger) {
          const currentBalance = await LeaveBalance.findOne({
            organizationId,
            staffId: staff._id,
            leavePolicyId: policy._id,
            periodYear: existingLedger.periodYear,
          }).lean();
          return {
            duplicate: true,
            balance: this.formatBalanceDTO({
              policy,
              balance: currentBalance,
              staffId: staff._id,
              periodYear: existingLedger.periodYear,
            }),
            entry: this.formatLedgerDTO({
              ...existingLedger,
              leavePolicyId: policy,
            }),
          };
        }
      }
      throw error;
    }
  }
}
