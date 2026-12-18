import { Router } from "express";
import { authenticate } from "../../middleware/auth.js";
import {
  requireBranchScope,
  requireOrganizationScope,
  requireActiveBranch,
} from "../../middleware/branchScope.js";
import { authorize } from "../../middleware/rbac.js";
import { validate } from "../../middleware/validate.js";
import * as financeController from "../../controllers/finance/finance.controller.js";
import * as financeValidation from "../../validation/finance/finance.validation.js";

const router = Router();

router.use(authenticate);
router.use(requireOrganizationScope);

// ==========================================
// Main Cash Register Operations
// ==========================================
const requireRegisterView = authorize(["finance.view", "finance.cash_register.view"]);

router.get(
  "/cash-register/status",
  requireActiveBranch,
  requireRegisterView,
  validate(financeValidation.cashRegisterStatusQuerySchema),
  financeController.getCashRegisterStatus
);

router.post(
  "/cash-register/initialize",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.edit"),
  validate(financeValidation.initializeCashRegisterSchema),
  financeController.initializeCashRegister
);

router.post(
  "/cash-register/open",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.create"),
  validate(financeValidation.openCashRegisterSchema),
  financeController.openCashRegister
);

router.post(
  "/cash-register/movements",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.create"),
  validate(financeValidation.createCashMovementSchema),
  financeController.recordCashMovement
);

router.get(
  "/cash-register/movements",
  requireActiveBranch,
  requireRegisterView,
  validate(financeValidation.listCashMovementsQuerySchema),
  financeController.listCashMovements
);

router.post(
  "/cash-register/movements/:movementId/confirm-receiver",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.edit"),
  validate(financeValidation.confirmCashMovementReceiverSchema),
  financeController.confirmCashMovementReceiver
);

router.post(
  "/cash-register/close",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.create"),
  validate(financeValidation.submitCashRegisterCloseSchema),
  financeController.submitCashRegisterClose
);

// ==========================================
// Day-End Register Closures
// ==========================================
router.get(
  "/day-closure/system-totals",
  requireActiveBranch,
  requireRegisterView,
  validate(financeValidation.getSystemTotalsQuerySchema),
  financeController.getSystemTotals
);

router.post(
  "/day-closure",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.create"),
  validate(financeValidation.submitDayClosureSchema),
  financeController.submitDayClosure
);

router.patch(
  "/day-closure/:id/approve",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.edit"),
  validate(financeValidation.approveDayClosureSchema),
  financeController.approveDayClosure
);

router.post(
  "/day-closure/:id/return-for-correction",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.edit"),
  validate(financeValidation.returnForCorrectionSchema),
  financeController.returnForCorrection
);

router.post(
  "/day-closure/:id/reopen",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.edit"),
  validate(financeValidation.reopenDayClosureSchema),
  financeController.reopenDayClosure
);

router.post(
  "/day-closure/:id/resolve-drift",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.edit"),
  validate(financeValidation.resolveCarryForwardDriftSchema),
  financeController.resolveCarryForwardDrift
);

router.post(
  "/day-closure/:id/correct-opening",
  requireActiveBranch,
  requireRegisterView,
  authorize("finance.edit"),
  validate(financeValidation.correctOpeningCashSchema),
  financeController.correctOpeningCash
);

router.get(
  "/day-closure/:id",
  requireBranchScope,
  requireRegisterView,
  financeController.getDayClosureById
);

router.get(
  "/day-closure",
  requireBranchScope,
  requireRegisterView,
  validate(financeValidation.listDayClosuresQuerySchema),
  financeController.listDayClosures
);

// ==========================================
// Financial Alerts & Obligations
// ==========================================
router.get(
  "/overview-alerts",
  requireBranchScope,
  authorize("finance.view"),
  financeController.getFinancialAlertsAndObligations
);

// ==========================================
// Operating Profit (P&L MVP)
// ==========================================
router.get(
  "/operating-profit",
  requireBranchScope,
  authorize("finance.view"),
  validate(financeValidation.getOperatingProfitQuerySchema),
  financeController.getOperatingProfit
);

// ==========================================
// Branch Performance Matrix
// ==========================================
router.get(
  "/branch-performance",
  requireBranchScope,
  authorize("finance.view"),
  validate(financeValidation.getBranchPerformanceQuerySchema),
  financeController.getBranchPerformance
);

// ==========================================
// Unified Financial Transactions Explorer
// ==========================================
router.get(
  "/transactions",
  requireBranchScope,
  authorize("finance.transactions.view"),
  validate(financeValidation.getTransactionsQuerySchema),
  financeController.getTransactions
);

// ==========================================
// Financial Audit History
// ==========================================
router.get(
  "/audit-history",
  requireBranchScope,
  authorize("finance.audit.view"),
  validate(financeValidation.getAuditHistoryQuerySchema),
  financeController.getAuditHistory
);

// ==========================================
// Financial Reports & CSV Export
// ==========================================
router.get(
  "/reports/summary",
  requireBranchScope,
  authorize("finance.view"),
  validate(financeValidation.getReportsQuerySchema),
  financeController.getFinancialReports
);

router.get(
  "/reports/export",
  requireBranchScope,
  authorize("finance.reports.export"),
  validate(financeValidation.getReportsQuerySchema),
  financeController.exportFinancialReport
);

export default router;
