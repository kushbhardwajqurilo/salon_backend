import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import mongoose from "mongoose";
import { LeaveBalanceService } from "../../services/leavePolicies/leaveBalance.service.js";
import { Staff } from "../../models/staff/staff.model.js";
import { LeavePolicy } from "../../models/leavePolicies/leavePolicy.model.js";
import { LeaveBalance } from "../../models/leavePolicies/leaveBalance.model.js";
import { LeaveBalanceLedger } from "../../models/leavePolicies/leaveBalanceLedger.model.js";

const mockChain = (value) => ({
  select: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  populate: jest.fn().mockReturnThis(),
  session: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(value),
});

describe("LeaveBalanceService", () => {
  const orgId = new mongoose.Types.ObjectId();
  const branchId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  const staffUserId = new mongoose.Types.ObjectId();
  const adminUserId = new mongoose.Types.ObjectId();
  const clPolicyId = new mongoose.Types.ObjectId();
  const slPolicyId = new mongoose.Types.ObjectId();
  const clBranchPolicyId = new mongoose.Types.ObjectId();

  let service;
  let mockAuditLogService;
  let mockEntitlementService;

  beforeEach(() => {
    jest.restoreAllMocks();
    mockAuditLogService = { createAuditLog: jest.fn().mockResolvedValue({}) };
    mockEntitlementService = { getOrCreateBalance: jest.fn() };
    service = new LeaveBalanceService({
      auditLogService: mockAuditLogService,
      entitlementService: mockEntitlementService,
    });
    jest.spyOn(service, "executeTx").mockImplementation(async (op) => op(null));
  });

  test("getStaffBalances returns projected values without DB writes and applies branch policy override", async () => {
    jest.spyOn(Staff, "findOne").mockReturnValue(
      mockChain({ _id: staffId, name: "Asha", staffCode: "STF-01", userId: staffUserId })
    );
    jest.spyOn(LeavePolicy, "find").mockReturnValue(
      mockChain([
        {
          _id: clPolicyId,
          branchId: null,
          code: "CL",
          name: "Casual Leave",
          isPaid: true,
          annualEntitlement: 12,
          isActive: true,
        },
        {
          _id: clBranchPolicyId,
          branchId,
          code: "CL",
          name: "Casual Leave (Branch)",
          isPaid: true,
          annualEntitlement: 14,
          isActive: true,
        },
        {
          _id: slPolicyId,
          branchId: null,
          code: "SL",
          name: "Sick Leave",
          isPaid: true,
          annualEntitlement: 6,
          isActive: true,
        },
      ])
    );
    jest.spyOn(LeaveBalance, "find").mockReturnValue(
      mockChain([
        {
          _id: new mongoose.Types.ObjectId(),
          leavePolicyId: slPolicyId,
          periodYear: 2026,
          openingBalance: 6,
          credits: 0,
          debits: 2,
          adjustments: 1,
          availableBalance: 5,
        },
      ])
    );

    const res = await service.getStaffBalances({
      organizationId: orgId,
      staffId,
      branchId: branchId.toString(),
      year: 2026,
      user: { id: adminUserId, hasOrgWideAccess: true },
    });

    expect(mockEntitlementService.getOrCreateBalance).not.toHaveBeenCalled();
    expect(res.balances).toHaveLength(2);

    const cl = res.balances.find((b) => b.policyCode === "CL");
    expect(cl.policyName).toBe("Casual Leave (Branch)");
    expect(cl.isProjected).toBe(true);
    expect(cl.availableBalance).toBe(14);
    expect(cl.takenDays).toBe(0);

    const sl = res.balances.find((b) => b.policyCode === "SL");
    expect(sl.isProjected).toBe(false);
    expect(sl.availableBalance).toBe(5);
    expect(sl.takenDays).toBe(2);
    expect(sl.adjustments).toBe(1);

    expect(res.totals).toEqual({
      paidAvailable: 19,
      paidTaken: 2,
      paidAllocated: 21,
    });
  });

  test("rejects non-manager viewing another staff member's balances", async () => {
    jest.spyOn(Staff, "findOne").mockReturnValue(
      mockChain({ _id: staffId, name: "Asha", staffCode: "STF-01", userId: staffUserId })
    );

    await expect(
      service.getStaffBalances({
        organizationId: orgId,
        staffId,
        year: 2026,
        user: {
          id: new mongoose.Types.ObjectId(),
          hasOrgWideAccess: false,
          permissions: ["employees.leaves.view"],
        },
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  test("allows staff member to view their own leave balances", async () => {
    jest.spyOn(Staff, "findOne").mockReturnValue(
      mockChain({ _id: staffId, name: "Asha", staffCode: "STF-01", userId: staffUserId })
    );
    jest.spyOn(LeavePolicy, "find").mockReturnValue(mockChain([]));
    jest.spyOn(LeaveBalance, "find").mockReturnValue(mockChain([]));

    const res = await service.getStaffBalances({
      organizationId: orgId,
      staffId,
      year: 2026,
      user: {
        id: staffUserId,
        hasOrgWideAccess: false,
        permissions: ["employees.leaves.view"],
      },
    });
    expect(res.staff.id).toBe(staffId.toString());
  });

  test("adjustStaffBalance updates balance, writes ledger row, and logs audit atomically", async () => {
    const balanceDoc = {
      _id: new mongoose.Types.ObjectId(),
      leavePolicyId: clPolicyId,
      periodYear: 2026,
      openingBalance: 12,
      credits: 0,
      debits: 2,
      adjustments: 0,
      availableBalance: 10,
      save: jest.fn().mockResolvedValue(undefined),
    };
    const policy = {
      _id: clPolicyId,
      code: "CL",
      name: "Casual Leave",
      isPaid: true,
      annualEntitlement: 12,
      allowNegativeBalance: false,
      isActive: true,
    };
    const ledgerId = new mongoose.Types.ObjectId();

    jest.spyOn(Staff, "findOne").mockReturnValue(
      mockChain({ _id: staffId, name: "Asha", staffCode: "STF-01" })
    );
    jest.spyOn(LeavePolicy, "findOne").mockReturnValue(mockChain(policy));
    jest.spyOn(LeaveBalanceLedger, "findOne").mockReturnValue(mockChain(null));
    mockEntitlementService.getOrCreateBalance.mockResolvedValue(balanceDoc);
    jest.spyOn(LeaveBalanceLedger, "create").mockResolvedValue([
      {
        toObject: () => ({
          _id: ledgerId,
          staffId,
          leavePolicyId: clPolicyId,
          periodYear: 2026,
          entryType: "adjustment",
          deltaDays: 2,
          balanceAfter: 12,
          reason: "Carry forward bonus",
          actorId: adminUserId,
          createdAt: new Date("2026-12-23T00:00:00Z"),
        }),
      },
    ]);

    const res = await service.adjustStaffBalance({
      organizationId: orgId,
      staffId,
      leavePolicyId: clPolicyId,
      periodYear: 2026,
      deltaDays: 2,
      reason: "Carry forward bonus",
      idempotencyKey: "adj-001",
      actorId: adminUserId,
    });

    expect(res.duplicate).toBe(false);
    expect(balanceDoc.adjustments).toBe(2);
    expect(balanceDoc.availableBalance).toBe(12);
    expect(balanceDoc.save).toHaveBeenCalled();
    expect(res.entry.entryType).toBe("adjustment");
    expect(res.entry.deltaDays).toBe(2);
    expect(res.entry.balanceAfter).toBe(12);
    expect(mockAuditLogService.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "LEAVE_BALANCE_ADJUSTED" }),
      orgId,
      adminUserId,
      null
    );
  });

  test("adjustStaffBalance is idempotent on repeated idempotencyKey", async () => {
    const policy = {
      _id: clPolicyId,
      code: "CL",
      name: "Casual Leave",
      isPaid: true,
      annualEntitlement: 12,
      isActive: true,
    };
    const existingEntry = {
      _id: new mongoose.Types.ObjectId(),
      staffId,
      leavePolicyId: clPolicyId,
      periodYear: 2026,
      entryType: "adjustment",
      deltaDays: 2,
      balanceAfter: 12,
      reason: "Carry forward bonus",
      actorId: adminUserId,
      createdAt: new Date("2026-12-23T00:00:00Z"),
    };

    jest.spyOn(Staff, "findOne").mockReturnValue(
      mockChain({ _id: staffId, name: "Asha", staffCode: "STF-01" })
    );
    jest.spyOn(LeavePolicy, "findOne").mockReturnValue(mockChain(policy));
    jest.spyOn(LeaveBalanceLedger, "findOne").mockReturnValue(mockChain(existingEntry));
    jest.spyOn(LeaveBalance, "findOne").mockReturnValue(
      mockChain({
        _id: new mongoose.Types.ObjectId(),
        leavePolicyId: clPolicyId,
        periodYear: 2026,
        openingBalance: 12,
        credits: 0,
        debits: 2,
        adjustments: 2,
        availableBalance: 12,
      })
    );

    const res = await service.adjustStaffBalance({
      organizationId: orgId,
      staffId,
      leavePolicyId: clPolicyId,
      periodYear: 2026,
      deltaDays: 2,
      reason: "Carry forward bonus",
      idempotencyKey: "adj-001",
      actorId: adminUserId,
    });

    expect(res.duplicate).toBe(true);
    expect(mockEntitlementService.getOrCreateBalance).not.toHaveBeenCalled();
    expect(mockAuditLogService.createAuditLog).not.toHaveBeenCalled();
  });

  test("adjustStaffBalance rejects negative resulting balance when policy forbids it", async () => {
    const balanceDoc = {
      _id: new mongoose.Types.ObjectId(),
      leavePolicyId: clPolicyId,
      periodYear: 2026,
      availableBalance: 1,
      adjustments: 0,
      save: jest.fn(),
    };
    jest.spyOn(Staff, "findOne").mockReturnValue(
      mockChain({ _id: staffId, name: "Asha", staffCode: "STF-01" })
    );
    jest.spyOn(LeavePolicy, "findOne").mockReturnValue(
      mockChain({
        _id: clPolicyId,
        code: "CL",
        name: "Casual Leave",
        isPaid: true,
        allowNegativeBalance: false,
      })
    );
    jest.spyOn(LeaveBalanceLedger, "findOne").mockReturnValue(mockChain(null));
    mockEntitlementService.getOrCreateBalance.mockResolvedValue(balanceDoc);

    await expect(
      service.adjustStaffBalance({
        organizationId: orgId,
        staffId,
        leavePolicyId: clPolicyId,
        periodYear: 2026,
        deltaDays: -5,
        reason: "Correction",
        idempotencyKey: "adj-neg",
        actorId: adminUserId,
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(balanceDoc.save).not.toHaveBeenCalled();
  });
});
