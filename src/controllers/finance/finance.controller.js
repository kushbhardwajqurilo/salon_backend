import { FinanceService } from "../../services/finance/finance.service.js";
import { asyncHandler, AppError } from "../../utils/errors.js";
import { AuditLogService, extractAuditContext } from "../../services/audit/auditLog.service.js";
import { AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";
import { hasUserPermission } from "../../middleware/rbac.js";

const auditLogService = new AuditLogService();

export const getCashRegisterStatus = asyncHandler(async (req, res) => {
  const result = await FinanceService.getCashRegisterStatus(
    req.organizationId,
    req.branchId,
    req.query.businessDate
  );
  res.status(200).json({ success: true, data: result });
});

export const initializeCashRegister = asyncHandler(async (req, res) => {
  const { closure, isIdempotentReplay } = await FinanceService.initializeCashRegister(
    req.organizationId,
    req.branchId,
    req.user._id,
    req.body
  );
  if (!isIdempotentReplay) {
    await auditLogService.createAuditLog(
      {
        action: AUDIT_ACTIONS.CASH_REGISTER_INITIALIZED,
        entityType: "DayClosure",
        entityId: closure._id || closure.id,
        branchId: req.branchId,
        description: `Main Cash Register initialized for ${req.body.businessDate}`,
        ...extractAuditContext(req),
        metadata: {
          businessDate: req.body.businessDate,
          initialOpeningCashPaise: req.body.initialOpeningCashPaise,
          notes: req.body.notes || "",
        },
      },
      req.organizationId,
      req.user._id
    );
  }
  res.status(isIdempotentReplay ? 200 : 201).json({
    success: true,
    data: closure,
    isIdempotentReplay,
  });
});

export const openCashRegister = asyncHandler(async (req, res) => {
  const { closure, isIdempotentReplay } = await FinanceService.openCashRegister(
    req.organizationId,
    req.branchId,
    req.user,
    req.body
  );
  if (!isIdempotentReplay) {
    await auditLogService.createAuditLog(
      {
        action: AUDIT_ACTIONS.CASH_REGISTER_OPENED,
        entityType: "DayClosure",
        entityId: closure._id || closure.id,
        branchId: req.branchId,
        description: `Main Cash Register opened for ${req.body.businessDate}`,
        ...extractAuditContext(req),
        metadata: {
          businessDate: req.body.businessDate,
          opening: closure.opening,
        },
      },
      req.organizationId,
      req.user._id
    );
  }
  res.status(isIdempotentReplay ? 200 : 201).json({
    success: true,
    data: closure,
    isIdempotentReplay,
  });
});

export const recordCashMovement = asyncHandler(async (req, res) => {
  const { movement, isIdempotentReplay } = await FinanceService.recordCashMovement(
    req.organizationId,
    req.branchId,
    req.user._id,
    req.body
  );
  if (!isIdempotentReplay) {
    await auditLogService.createAuditLog(
      {
        action: AUDIT_ACTIONS.CASH_MOVEMENT_RECORDED,
        entityType: "CashRegisterMovement",
        entityId: movement._id || movement.id,
        branchId: req.branchId,
        description: `Cash register movement (${movement.type}) recorded to ${movement.destination}`,
        ...extractAuditContext(req),
        metadata: {
          businessDate: movement.businessDate,
          type: movement.type,
          amountPaise: movement.amountPaise,
          destination: movement.destination,
          reason: movement.reason,
          referenceNumber: movement.referenceNumber,
          receiverConfirmation: movement.receiverConfirmation,
        },
      },
      req.organizationId,
      req.user._id
    );
  }
  res.status(isIdempotentReplay ? 200 : 201).json({
    success: true,
    data: movement,
    isIdempotentReplay,
  });
});

export const listCashMovements = asyncHandler(async (req, res) => {
  const result = await FinanceService.listCashMovements(
    req.organizationId,
    req.branchId,
    req.query.businessDate
  );
  res.status(200).json({ success: true, data: result });
});

export const confirmCashMovementReceiver = asyncHandler(async (req, res) => {
  const result = await FinanceService.confirmCashMovementReceiver(
    req.organizationId,
    req.branchId,
    req.params.movementId,
    req.user._id,
    req.body
  );
  res.status(result.isIdempotentReplay ? 200 : 201).json({
    success: true,
    data: result.movement,
    isIdempotentReplay: result.isIdempotentReplay,
  });
});

export const submitCashRegisterClose = asyncHandler(async (req, res) => {
  const { closure, isIdempotentReplay } =
    await FinanceService.submitCashRegisterClose(
      req.organizationId,
      req.branchId,
      req.user._id,
      req.body
    );
  if (!isIdempotentReplay) {
    await auditLogService.createAuditLog(
      {
        action: AUDIT_ACTIONS.CASH_REGISTER_CLOSED,
        entityType: "DayClosure",
        entityId: closure._id || closure.id,
        branchId: req.branchId,
        description: `Main Cash Register closure submitted for ${req.body.businessDate}`,
        ...extractAuditContext(req),
        metadata: {
          businessDate: req.body.businessDate,
          cashRegisterSummary: closure.cashRegisterSummary,
          discrepancy: closure.discrepancy,
          isResubmission: Boolean(closure.revisionHistory?.length),
        },
      },
      req.organizationId,
      req.user._id
    );
  }
  res.status(isIdempotentReplay ? 200 : 201).json({
    success: true,
    data: closure,
    isIdempotentReplay,
  });
});

export const returnForCorrection = asyncHandler(async (req, res) => {
  const { closure, previousSnapshot } =
    await FinanceService.returnForCorrection(
      req.organizationId,
      req.params.id,
      req.branchId,
      req.user._id,
      req.body.reason
    );
  await auditLogService.createAuditLog(
    {
      action: AUDIT_ACTIONS.CASH_CLOSURE_RETURNED_FOR_CORRECTION,
      entityType: "DayClosure",
      entityId: req.params.id,
      branchId: closure.branchId || req.branchId,
      description: `Submitted day closure returned for correction`,
      ...extractAuditContext(req),
      metadata: {
        businessDate: closure.businessDate,
        reason: req.body.reason,
        previousSnapshot,
      },
    },
    req.organizationId,
    req.user._id
  );
  res.status(200).json({ success: true, data: closure });
});

export const reopenDayClosure = asyncHandler(async (req, res) => {
  const { closure, previousSnapshot } =
    await FinanceService.reopenDayClosure(
      req.organizationId,
      req.params.id,
      req.branchId,
      req.user._id,
      req.body.reason
    );
  await auditLogService.createAuditLog(
    {
      action: AUDIT_ACTIONS.CASH_REGISTER_REOPENED,
      entityType: "DayClosure",
      entityId: req.params.id,
      branchId: closure.branchId || req.branchId,
      description: `Approved day closure reopened for audited correction`,
      ...extractAuditContext(req),
      metadata: {
        businessDate: closure.businessDate,
        reason: req.body.reason,
        previousSnapshot,
      },
    },
    req.organizationId,
    req.user._id
  );
  res.status(200).json({ success: true, data: closure });
});

export const resolveCarryForwardDrift = asyncHandler(async (req, res) => {
  const closure = await FinanceService.resolveCarryForwardDrift(
    req.organizationId,
    req.params.id,
    req.branchId,
    req.user._id,
    req.body.resolutionNote
  );
  await auditLogService.createAuditLog(
    {
      action: AUDIT_ACTIONS.CARRY_FORWARD_DRIFT_RESOLVED,
      entityType: "DayClosure",
      entityId: req.params.id,
      branchId: closure.branchId || req.branchId,
      description: `Carry-forward drift resolved for ${closure.businessDate}`,
      ...extractAuditContext(req),
      metadata: {
        businessDate: closure.businessDate,
        carryForwardDrift: closure.carryForwardDrift,
      },
    },
    req.organizationId,
    req.user._id
  );
  res.status(200).json({ success: true, data: closure });
});

export const correctOpeningCash = asyncHandler(async (req, res) => {
  const { closure, isIdempotentReplay } =
    await FinanceService.correctOpeningCash(
      req.organizationId,
      req.params.id,
      req.branchId,
      req.user._id,
      req.body.correctedOpeningCashPaise,
      req.body.correctionReason
    );
  if (!isIdempotentReplay) {
    await auditLogService.createAuditLog(
      {
        action: AUDIT_ACTIONS.CASH_REGISTER_OPENING_CORRECTED,
        entityType: "DayClosure",
        entityId: req.params.id,
        branchId: closure.branchId || req.branchId,
        description: `Main Cash Register opening corrected for ${closure.businessDate}`,
        ...extractAuditContext(req),
        metadata: {
          businessDate: closure.businessDate,
          correctedOpeningCashPaise: req.body.correctedOpeningCashPaise,
          correctionReason: req.body.correctionReason,
          openingCorrectionHistory:
            closure.opening?.correctionHistory?.[
              closure.opening.correctionHistory.length - 1
            ] || null,
          carryForwardDrift: closure.carryForwardDrift,
        },
      },
      req.organizationId,
      req.user._id
    );
  }
  res.status(200).json({ success: true, data: closure });
});

export const getSystemTotals = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;
  const { businessDate } = req.query;

  const result = await FinanceService.getSystemTotals(
    organizationId,
    branchId,
    businessDate
  );
  res.status(200).json({ success: true, data: result });
});

export const submitDayClosure = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;

  const result = await FinanceService.submitDayClosure(
    organizationId,
    branchId,
    req.user._id,
    req.body
  );
  await auditLogService.createAuditLog(
    {
      action: AUDIT_ACTIONS.CASH_REGISTER_CLOSED,
      entityType: "DayClosure",
      entityId: result._id || result.id,
      branchId: branchId || null,
      description: `Day closure submitted`,
      ...extractAuditContext(req),
      metadata: { businessDate: req.body?.businessDate },
    },
    organizationId,
    req.user._id
  );
  res.status(201).json({ success: true, data: result });
});

export const approveDayClosure = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;
  const closureId = req.params.id;
  const { managerNotes } = req.body;

  const result = await FinanceService.approveDayClosure(
    organizationId,
    closureId,
    branchId,
    req.user._id,
    managerNotes
  );
  await auditLogService.createAuditLog(
    {
      action: AUDIT_ACTIONS.FINANCE_RECONCILED,
      entityType: "DayClosure",
      entityId: closureId,
      branchId: result?.branchId || branchId || null,
      description: `Day closure approved and reconciled`,
      ...extractAuditContext(req),
      metadata: {
        managerNotes,
        cashRegisterSummary: result?.cashRegisterSummary || null,
        reopenCount: result?.revisionHistory?.length || 0,
      },
    },
    organizationId,
    req.user._id
  );
  res.status(200).json({ success: true, data: result });
});

export const listDayClosures = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;

  if (!branchId && !(await hasUserPermission(req.user, "finance.view"))) {
    throw new AppError("Active branch selection (X-Branch-Id) is required.", 400);
  }

  const result = await FinanceService.listDayClosures(
    organizationId,
    branchId,
    req.query
  );
  res.status(200).json({ success: true, ...result });
});

export const getDayClosureById = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;
  const closureId = req.params.id;

  if (!branchId && !(await hasUserPermission(req.user, "finance.view"))) {
    throw new AppError("Active branch selection (X-Branch-Id) is required.", 400);
  }

  const result = await FinanceService.getDayClosureById(
    organizationId,
    closureId,
    branchId
  );
  res.status(200).json({ success: true, data: result });
});

export const getOperatingProfit = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId; // Null for organization-wide view
  const { startDate, endDate } = req.query;

  const result = await FinanceService.getOperatingProfit(
    organizationId,
    branchId,
    startDate,
    endDate
  );
  res.status(200).json({ success: true, data: result });
});

export const getFinancialAlertsAndObligations = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;

  const result = await FinanceService.getFinancialAlertsAndObligations(
    organizationId,
    branchId
  );
  res.status(200).json({ success: true, data: result });
});

export const getBranchPerformance = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId; // Undefined if authorized for org-wide view
  const { startDate, endDate, page, limit } = req.query;

  const result = await FinanceService.getBranchPerformance(
    organizationId,
    branchId,
    startDate,
    endDate,
    { page, limit }
  );
  res.status(200).json({ success: true, data: result });
});

export const getTransactions = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;

  const result = await FinanceService.getTransactions(
    organizationId,
    branchId,
    req.query
  );
  res.status(200).json({ success: true, ...result });
});

export const getAuditHistory = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;

  const result = await FinanceService.getAuditHistory(
    organizationId,
    branchId,
    req.query
  );
  res.status(200).json({ success: true, ...result });
});

export const getFinancialReports = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;

  const result = await FinanceService.getFinancialReports(
    organizationId,
    branchId,
    { ...req.query, format: "json" }
  );
  res.status(200).json({ success: true, data: result.data });
});

export const exportFinancialReport = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const branchId = req.branchId;

  const result = await FinanceService.getFinancialReports(
    organizationId,
    branchId,
    { ...req.query, format: "csv" }
  );

  await auditLogService.createAuditLog(
    {
      action: AUDIT_ACTIONS.SENSITIVE_DATA_EXPORTED,
      entityType: "FinancialReport",
      entityId: null,
      branchId: branchId || null,
      description: `Financial report exported (${result.filename})`,
      ...extractAuditContext(req),
      metadata: { filename: result.filename, format: "csv" },
    },
    organizationId,
    req.user._id
  );

  res.setHeader("Content-Type", "text/csv");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${result.filename}"`
  );
  res.status(200).send(result.data);
});
