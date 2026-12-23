import { asyncHandler } from "../../utils/errors.js";
import { sendResponse } from "../../utils/response.js";
import { LeaveBalanceService } from "../../services/leavePolicies/leaveBalance.service.js";

const leaveBalanceService = new LeaveBalanceService();

export const getStaffBalances = asyncHandler(async (req, res) => {
  const result = await leaveBalanceService.getStaffBalances({
    organizationId: req.organizationId,
    staffId: req.query.staffId,
    branchId: req.branchId || null,
    year: req.query.year || new Date().getUTCFullYear(),
    user: req.user,
  });
  return sendResponse(res, 200, "Leave balances retrieved successfully", result);
});

export const getStaffBalanceLedger = asyncHandler(async (req, res) => {
  const result = await leaveBalanceService.getStaffBalanceLedger({
    organizationId: req.organizationId,
    staffId: req.query.staffId,
    year: req.query.year ?? null,
    leavePolicyId: req.query.leavePolicyId || null,
    limit: req.query.limit || 50,
    user: req.user,
  });
  return sendResponse(
    res,
    200,
    "Leave balance ledger retrieved successfully",
    result
  );
});

export const adjustStaffBalance = asyncHandler(async (req, res) => {
  const idempotencyKey =
    req.headers["idempotency-key"] ||
    req.headers["x-idempotency-key"] ||
    req.body.idempotencyKey;

  const result = await leaveBalanceService.adjustStaffBalance({
    organizationId: req.organizationId,
    staffId: req.body.staffId,
    leavePolicyId: req.body.leavePolicyId,
    periodYear: req.body.periodYear,
    deltaDays: req.body.deltaDays,
    reason: req.body.reason,
    idempotencyKey,
    actorId: req.user.id,
  });

  return sendResponse(
    res,
    result.duplicate ? 200 : 201,
    result.duplicate
      ? "Duplicate adjustment ignored; existing ledger entry returned"
      : "Leave balance adjusted successfully",
    result
  );
});
