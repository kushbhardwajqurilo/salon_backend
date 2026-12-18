import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
  jest,
} from "@jest/globals";
import mongoose from "mongoose";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../../../app.mjs";
import { getIsolatedTestMongoUri } from "../testSetup.js";
import { Organization } from "../../models/organizations/organization.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { User } from "../../models/users/user.model.js";
import { Role } from "../../models/roles/role.model.js";
import { Permission } from "../../models/permissions/permission.model.js";
import { Payment } from "../../models/billing/payment.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { RefundCase } from "../../models/billing/refundCase.model.js";
import { Expense } from "../../models/expenses/expense.model.js";
import { PettyCashTransaction } from "../../models/expenses/pettyCash.model.js";
import { DayClosure } from "../../models/finance/dayClosure.model.js";
import { CashRegisterMovement } from "../../models/finance/cashRegisterMovement.model.js";
import { AuditLog, AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";
import { AuditLogService } from "../../services/audit/auditLog.service.js";
import { CANONICAL_PERMISSIONS } from "../../config/permissions.js";
import { FinanceService } from "../../services/finance/finance.service.js";
import { BillingService } from "../../services/billing/billing.service.js";
import { refundService } from "../../services/billing/refund.service.js";
import { redis } from "../../utils/redis.js";

jest.spyOn(redis, "get").mockResolvedValue(null);
jest.spyOn(redis, "setex").mockResolvedValue("OK");

const billingService = new BillingService();

describe("Main Cash Register P0 Integration, Security & Workflow Suite", () => {
  jest.setTimeout(60000);

  let org;
  let branchA;
  let branchB;
  let permMap;

  // Users & tokens covering arbitrary role names & exact permission sets
  let createOnlyToken;
  let editOnlyToken;
  let registerViewOnlyOrgWideToken;
  let registerOperatorUser;
  let registerOperatorToken;
  let managerOneUser;
  let managerOneToken;
  let managerTwoUser;
  let managerTwoToken;

  const signToken = (user, roleName) =>
    jwt.sign(
      {
        id: user._id.toString(),
        userId: user._id.toString(),
        organizationId: org._id.toString(),
        email: user.email,
        roles: [roleName],
      },
      process.env.JWT_SECRET || "test_jwt_secret",
      { expiresIn: "1h" }
    );

  const createCustomRoleUser = async ({
    name,
    email,
    phone,
    roleName,
    permNames,
    branches,
    hasOrgWideAccess = false,
  }) => {
    const perms = permNames.map((n) => permMap.get(n)).filter(Boolean);
    const role = await Role.create({
      name: roleName,
      description: `Test role ${roleName}`,
      organizationId: org._id,
      permissions: perms.map((p) => p._id),
      isSystem: false,
    });
    const user = await User.create({
      name,
      email,
      phone,
      password: "Password123!",
      role: role._id,
      organizationId: org._id,
      hasOrgWideAccess,
      branchAccess: branches.map((b) => ({
        branchId: b._id,
        branchName: b.name,
        isActive: true,
      })),
    });
    return { user, token: signToken(user, roleName) };
  };

  beforeAll(async () => {
    const dbUri = getIsolatedTestMongoUri("finance_test");
    await mongoose.connect(dbUri);

    permMap = new Map();
    for (const perm of CANONICAL_PERMISSIONS) {
      const doc = await Permission.findOneAndUpdate(
        { name: perm.name },
        { ...perm },
        { upsert: true, returnDocument: "after" }
      );
      permMap.set(perm.name, doc);
    }

    org = await Organization.create({
      name: "Main Cash Register Salon Org",
      expenseApprovalThreshold: 5000,
      allowedExpenseCategories: ["utilities", "maintenance", "other"],
    });

    branchA = await Branch.create({
      name: "Main Register Branch A",
      organizationId: org._id,
      timezone: "Asia/Kolkata",
    });

    branchB = await Branch.create({
      name: "Main Register Branch B",
      organizationId: org._id,
      timezone: "America/New_York",
    });

    ({ token: createOnlyToken } = await createCustomRoleUser({
      name: "Create Only User",
      email: "mcr.createonly@salon.test",
      phone: "+919900110001",
      roleName: "custom_create_only",
      permNames: ["finance.create"],
      branches: [branchA],
    }));

    ({ token: editOnlyToken } = await createCustomRoleUser({
      name: "Edit Only User",
      email: "mcr.editonly@salon.test",
      phone: "+919900110002",
      roleName: "custom_edit_only",
      permNames: ["finance.edit"],
      branches: [branchA],
    }));

    ({ token: registerViewOnlyOrgWideToken } = await createCustomRoleUser({
      name: "Register View Only",
      email: "mcr.viewonly@salon.test",
      phone: "+919900110003",
      roleName: "custom_register_viewer",
      permNames: ["finance.cash_register.view"],
      branches: [branchA],
      hasOrgWideAccess: true, // Even if true, finance.cash_register.view alone must NEVER expose org-wide data
    }));

    ({ user: registerOperatorUser, token: registerOperatorToken } =
      await createCustomRoleUser({
        name: "Front Desk Lead",
        email: "mcr.operator@salon.test",
        phone: "+919900110004",
        roleName: "front_desk_lead", // Non-standard role name
        permNames: ["finance.cash_register.view", "finance.create"],
        branches: [branchA],
      }));

    ({ user: managerOneUser, token: managerOneToken } =
      await createCustomRoleUser({
        name: "Branch Manager One",
        email: "mcr.manager1@salon.test",
        phone: "+919900110005",
        roleName: "branch_mgr_one",
        permNames: [
          "finance.view",
          "finance.cash_register.view",
          "finance.create",
          "finance.edit",
          "finance.audit.view",
        ],
        branches: [branchA, branchB],
        hasOrgWideAccess: true,
      }));

    ({ user: managerTwoUser, token: managerTwoToken } =
      await createCustomRoleUser({
        name: "Branch Manager Two",
        email: "mcr.manager2@salon.test",
        phone: "+919900110006",
        roleName: "branch_mgr_two",
        permNames: [
          "finance.cash_register.view",
          "finance.create",
          "finance.edit",
        ],
        branches: [branchA],
      }));
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  describe("1. Permission Matrix (AND+OR), Branch Isolation & IANA Timezone Math", () => {
    it("blocks finance.create alone and finance.edit alone from viewing or writing Main Cash Register", async () => {
      const s1 = await request(app)
        .get("/api/v1/finance/cash-register/status")
        .set("Authorization", `Bearer ${createOnlyToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .query({ businessDate: "2026-12-01" });
      expect(s1.status).toBe(403);

      const s2 = await request(app)
        .post("/api/v1/finance/cash-register/open")
        .set("Authorization", `Bearer ${createOnlyToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ businessDate: "2026-12-01", physicalOpeningCashPaise: 100000 });
      expect(s2.status).toBe(403);

      const e1 = await request(app)
        .post("/api/v1/finance/cash-register/initialize")
        .set("Authorization", `Bearer ${editOnlyToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ businessDate: "2026-12-01", initialOpeningCashPaise: 100000 });
      expect(e1.status).toBe(403);
    });

    it("enforces read-only active-branch isolation for finance.cash_register.view alone", async () => {
      const ok = await request(app)
        .get("/api/v1/finance/cash-register/status")
        .set("Authorization", `Bearer ${registerViewOnlyOrgWideToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .query({ businessDate: "2026-12-01" });
      expect(ok.status).toBe(200);
      expect(ok.body.data.isInitialized).toBe(false);

      // Must reject missing X-Branch-Id on /day-closure even when hasOrgWideAccess=true if lacking finance.view
      const noBranch = await request(app)
        .get("/api/v1/finance/day-closure")
        .set("Authorization", `Bearer ${registerViewOnlyOrgWideToken}`);
      expect(noBranch.status).toBe(400);

      // Must reject "all" on register endpoints
      const allBranch = await request(app)
        .get("/api/v1/finance/cash-register/status")
        .set("Authorization", `Bearer ${registerViewOnlyOrgWideToken}`)
        .set("X-Branch-Id", "all")
        .query({ businessDate: "2026-12-01" });
      expect(allBranch.status).toBe(400);

      // Must block sensitive finance/audit/profit endpoints
      const profit = await request(app)
        .get("/api/v1/finance/operating-profit")
        .set("Authorization", `Bearer ${registerViewOnlyOrgWideToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .query({ startDate: "2026-12-01", endDate: "2026-12-31" });
      expect(profit.status).toBe(403);

      const audit = await request(app)
        .get("/api/v1/finance/audit-history")
        .set("Authorization", `Bearer ${registerViewOnlyOrgWideToken}`)
        .set("X-Branch-Id", branchA._id.toString());
      expect(audit.status).toBe(403);

      // Must block writes without finance.create / finance.edit
      const writeAttempt = await request(app)
        .post("/api/v1/finance/cash-register/open")
        .set("Authorization", `Bearer ${registerViewOnlyOrgWideToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ businessDate: "2026-12-01", physicalOpeningCashPaise: 100000 });
      expect(writeAttempt.status).toBe(403);
    });

    it("blocks cross-branch access for operator assigned only to Branch A", async () => {
      const res = await request(app)
        .get("/api/v1/finance/cash-register/status")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchB._id.toString())
        .query({ businessDate: "2026-12-01" });
      expect(res.status).toBe(403);
    });

    it("computes arbitrary IANA timezone bounds accurately (IST and America/New_York)", () => {
      const ist = FinanceService.getBranchDayBounds("2026-12-02", "Asia/Kolkata");
      expect(ist.startUtc.toISOString()).toBe("2026-12-01T18:30:00.000Z");
      expect(ist.endUtc.toISOString()).toBe("2026-12-02T18:29:59.999Z");

      const nyWinter = FinanceService.getBranchDayBounds("2026-12-02", "America/New_York");
      expect(nyWinter.startUtc.toISOString()).toBe("2026-12-02T05:00:00.000Z");
      expect(nyWinter.endUtc.toISOString()).toBe("2026-12-03T04:59:59.999Z");
    });
  });

  describe("2. Legacy Reference, One-Time Initialization & Validation", () => {
    it("shows legacy cash as read-only reference without auto-filling, and handles invalid/missing legacy cash", async () => {
      // Seed an approved legacy closure for Branch A on 2026-11-30
      const legacyDoc = await DayClosure.create({
        organizationId: org._id,
        branchId: branchA._id,
        businessDate: "2026-11-30",
        branchTimezone: "Asia/Kolkata",
        systemTotals: { cash: 4500, card: 0, upi: 0, other: 0, totalCollected: 4500, totalRefunded: 0, netExpected: 4500 },
        physicalCounts: { cash: 4500, card: 0, upi: 0, other: 0, totalCounted: 4500 },
        discrepancy: { cashDelta: 0, cardDelta: 0, upiDelta: 0, otherDelta: 0, totalDelta: 0, reason: "" },
        reconciliationResult: "balanced",
        status: "approved",
        submittedBy: registerOperatorUser._id,
        approvedBy: managerOneUser._id,
        approvedAt: new Date(),
      });

      const statusRes = await request(app)
        .get("/api/v1/finance/cash-register/status")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .query({ businessDate: "2026-12-01" });
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.data.isInitialized).toBe(false);
      expect(statusRes.body.data.legacyReference).toMatchObject({
        available: true,
        businessDate: "2026-11-30",
        referenceCashPaise: 450000,
      });
      expect(statusRes.body.data.expectedOpeningCashPaise).toBe(0);

      // Invalid legacy cash (negative) reports available: false
      await DayClosure.updateOne({ _id: legacyDoc._id }, { $set: { "physicalCounts.cash": -10 } });
      const invalidRefRes = await request(app)
        .get("/api/v1/finance/cash-register/status")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .query({ businessDate: "2026-12-01" });
      expect(invalidRefRes.body.data.legacyReference.available).toBe(false);
      expect(invalidRefRes.body.data.legacyReference.referenceCashPaise).toBeNull();
    });

    it("rejects initialization by operator without finance.edit, rejects >₹10Cr / float paise, and enforces one-time init", async () => {
      const forbidden = await request(app)
        .post("/api/v1/finance/cash-register/initialize")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ businessDate: "2026-12-01", initialOpeningCashPaise: 500000 });
      expect(forbidden.status).toBe(403);

      // Rejects float paise and > ₹10 Cr
      const floatBad = await request(app)
        .post("/api/v1/finance/cash-register/initialize")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ businessDate: "2026-12-01", initialOpeningCashPaise: 5000.5 });
      expect(floatBad.status).toBe(400);

      const overCap = await request(app)
        .post("/api/v1/finance/cash-register/initialize")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ businessDate: "2026-12-01", initialOpeningCashPaise: 10_000_000_001 });
      expect(overCap.status).toBe(400);

      // Valid one-time init in 'open' state (never automatically 'submitted')
      const initRes = await request(app)
        .post("/api/v1/finance/cash-register/initialize")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: "2026-12-01",
          initialOpeningCashPaise: 500000, // ₹5,000.00
          notes: "Verified morning cash drawer",
          idempotencyKey: "init-branchA-1",
        });
      expect(initRes.status).toBe(201);
      expect(initRes.body.data.status).toBe("open");
      expect(initRes.body.data.opening.isInitialSetup).toBe(true);
      expect(initRes.body.data.opening.physicalOpeningCashPaise).toBe(500000);

      // Idempotent replay
      const replay = await request(app)
        .post("/api/v1/finance/cash-register/initialize")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: "2026-12-01",
          initialOpeningCashPaise: 500000,
          idempotencyKey: "init-branchA-1",
        });
      expect(replay.status).toBe(200);
      expect(replay.body.isIdempotentReplay).toBe(true);

      // Second init with different amount -> 409 Conflict
      const conflict = await request(app)
        .post("/api/v1/finance/cash-register/initialize")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: "2026-12-02",
          initialOpeningCashPaise: 600000,
        });
      expect(conflict.status).toBe(409);
    });
  });

  describe("3. Cash-Only Isolation, Movements, Append-Only Ledger & Closed-Day Guards", () => {
    const day1 = "2026-12-01";
    let invoiceDoc;
    let cashPaymentDoc;
    let refundCaseDoc;

    beforeAll(async () => {
      const customerId = new mongoose.Types.ObjectId();
      const serviceId = new mongoose.Types.ObjectId();

      invoiceDoc = await Invoice.create({
        organizationId: org._id,
        branchId: branchA._id,
        invoiceNumber: "INV-MCR-001",
        invoiceType: "appointment",
        customerId,
        customerSnapshot: { name: "Test Client", phone: "+919999000011" },
        lines: [
          {
            lineType: "service",
            serviceId,
            name: "Haircut & Spa",
            duration: 30,
            quantity: 1,
            unitPrice: 3000,
            lineTotal: 3000,
            discountAmount: 0,
            customerPayable: 3000,
          },
        ],
        subtotal: 3000,
        discountTotal: 0,
        grossPayable: 3000,
        payableAmount: 3000,
        amountPaid: 3000,
        amountDue: 0,
        status: "finalized",
        paymentStatus: "paid",
        createdBy: registerOperatorUser._id,
      });

      // Split payments on 2026-12-01 IST (04:30 UTC = 10:00 IST):
      // ₹1,500 cash + ₹1,500 UPI (plus ₹500 voided cash, ₹200 cash refund, and late-night 18:45 UTC = Dec 2 IST cash payment)
      await Payment.create([
        {
          organizationId: org._id,
          branchId: branchA._id,
          invoiceId: invoiceDoc._id,
          customerId,
          paymentNumber: "PAY-MCR-1",
          amount: 1500,
          method: "cash",
          type: "payment",
          status: "completed",
          recordedBy: registerOperatorUser._id,
          paymentDate: new Date("2026-12-01T04:30:00.000Z"),
        },
        {
          organizationId: org._id,
          branchId: branchA._id,
          invoiceId: invoiceDoc._id,
          customerId,
          paymentNumber: "PAY-MCR-2",
          amount: 1500,
          method: "upi",
          type: "payment",
          status: "completed",
          recordedBy: registerOperatorUser._id,
          paymentDate: new Date("2026-12-01T04:31:00.000Z"),
        },
        {
          organizationId: org._id,
          branchId: branchA._id,
          invoiceId: invoiceDoc._id,
          customerId,
          paymentNumber: "PAY-MCR-VOID",
          amount: 500,
          method: "cash",
          type: "payment",
          status: "voided",
          recordedBy: registerOperatorUser._id,
          paymentDate: new Date("2026-12-01T05:00:00.000Z"),
        },
        {
          organizationId: org._id,
          branchId: branchA._id,
          invoiceId: invoiceDoc._id,
          customerId,
          paymentNumber: "PAY-MCR-REF1",
          amount: -200,
          method: "cash",
          type: "refund",
          status: "completed",
          recordedBy: registerOperatorUser._id,
          paymentDate: new Date("2026-12-01T06:00:00.000Z"),
        },
      ]);

      // Expense & Petty Cash on same date must NOT affect Main Cash Register
      await Expense.create({
        organizationId: org._id,
        branchId: branchA._id,
        expenseCode: "EXP-MCR-1",
        category: "utilities",
        description: "Shop supplies",
        amount: 900,
        paymentMethod: "petty_cash",
        payeeName: "Local Vendor",
        approvalThresholdAtCreation: 5000,
        expenseDate: new Date("2026-12-01T07:00:00.000Z"),
        recordedBy: managerOneUser._id,
        approvalStatus: "approved",
        approvedBy: managerOneUser._id,
        approvedAt: new Date(),
      });

      await PettyCashTransaction.create({
        organizationId: org._id,
        branchId: branchA._id,
        transactionNumber: "PC-MCR-1",
        type: "expense_payout",
        amount: 400,
        description: "Tea/coffee",
        transactionDate: new Date("2026-12-01T07:05:00.000Z"),
        recordedBy: managerOneUser._id,
      });

      // Create an unsettled finalized invoice & pending RefundCase for closed-day guard tests
      const todayInvoice = await Invoice.create({
        organizationId: org._id,
        branchId: branchA._id,
        invoiceNumber: "INV-MCR-TODAY",
        invoiceType: "appointment",
        customerId,
        customerSnapshot: { name: "Today Client", phone: "+919999000022" },
        lines: [
          {
            lineType: "service",
            serviceId,
            name: "Coloring",
            duration: 30,
            quantity: 1,
            unitPrice: 2000,
            lineTotal: 2000,
            discountAmount: 0,
            customerPayable: 2000,
          },
        ],
        subtotal: 2000,
        discountTotal: 0,
        grossPayable: 2000,
        payableAmount: 2000,
        amountPaid: 0,
        amountDue: 2000,
        status: "finalized",
        paymentStatus: "unpaid",
        createdBy: registerOperatorUser._id,
      });
      invoiceDoc = todayInvoice;

      // Record a cash payment on today's open register (so we can test voidPayment lock later)
      const recorded = await billingService.recordPayment(
        todayInvoice._id,
        { amount: 1000, method: "cash", idempotencyKey: "pay-today-cash-1" },
        org._id,
        branchA._id,
        registerOperatorUser._id
      );
      cashPaymentDoc = recorded.payment;

      refundCaseDoc = await RefundCase.create({
        organizationId: org._id,
        branchId: branchA._id,
        invoiceId: todayInvoice._id,
        customerId,
        refundNumber: "RFC-MCR-1",
        refundMode: "financial_only",
        requestedAmountPaise: 30000,
        pendingAmountPaise: 30000,
        settledAmountPaise: 0,
        refundMethod: "cash",
        status: "pending",
        paymentSettlementStatus: "pending",
        reason: "Partial service refund",
        initiatedBy: registerOperatorUser._id,
      });
    });

    it("records append-only CashRegisterMovement with idempotency and blocks mutations on movement records", async () => {
      const movePayload = {
        businessDate: day1,
        type: "bank_deposit",
        amountPaise: 200000, // ₹2,000.00
        destination: "HDFC Bank ****1234",
        reason: "Mid-day cash drop",
        referenceNumber: "DEP-001",
        receiverConfirmation: {
          confirmed: true,
          receiverName: "Manager One",
          confirmedByName: "Manager One",
          confirmationNote: "Verified slip",
        },
        idempotencyKey: "move-dec1-1",
      };

      const res1 = await request(app)
        .post("/api/v1/finance/cash-register/movements")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send(movePayload);
      expect(res1.status).toBe(201);
      expect(res1.body.data.amountPaise).toBe(200000);

      // Same idempotencyKey + same payload -> 200 replay
      const resReplay = await request(app)
        .post("/api/v1/finance/cash-register/movements")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send(movePayload);
      expect(resReplay.status).toBe(200);
      expect(resReplay.body.isIdempotentReplay).toBe(true);

      // Same idempotencyKey + differing payload -> 409 Conflict
      const resConflict = await request(app)
        .post("/api/v1/finance/cash-register/movements")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ ...movePayload, amountPaise: 250000 });
      expect(resConflict.status).toBe(409);

      // Verify append-only immutability on CashRegisterMovement
      const moveId = res1.body.data.id;
      await expect(
        CashRegisterMovement.updateOne({ _id: moveId }, { $set: { amountPaise: 100 } })
      ).rejects.toThrow(/append-only/i);
      await expect(
        CashRegisterMovement.findOneAndDelete({ _id: moveId })
      ).rejects.toThrow(/append-only/i);
      const doc = await CashRegisterMovement.findById(moveId);
      doc.reason = "tampered";
      await expect(doc.save()).rejects.toThrow(/append-only/i);
    });

    it("confirms a pending receiver atomically, audits it, and preserves movement fields", async () => {
      const confirmationBusinessDate = "2026-12-04";
      const isolatedClosure = await DayClosure.create({
        organizationId: org._id,
        branchId: branchA._id,
        businessDate: confirmationBusinessDate,
        branchTimezone: "Asia/Kolkata",
        status: "open",
      });
      const pendingMovement = await CashRegisterMovement.create({
        organizationId: org._id,
        branchId: branchA._id,
        dayClosureId: isolatedClosure._id,
        businessDate: confirmationBusinessDate,
        type: "owner_withdrawal",
        amountPaise: 5000,
        destination: "Owner",
        reason: "Pending receiver test",
        receiverConfirmation: { confirmed: false, confirmedByName: "", confirmationNote: "" },
        createdBy: registerOperatorUser._id,
        idempotencyKey: "move-confirm-pending-isolated",
        requestPayloadHash: "isolated-confirmation-test",
      });
      const movementId = pendingMovement._id.toString();

      const unauthorized = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${movementId}/confirm-receiver`)
        .set("Authorization", `Bearer ${registerViewOnlyOrgWideToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          receiverName: "Safe Receiver",
          confirmationNote: "Receipt verified",
          idempotencyKey: "confirm-unauthorized",
        });
      expect(unauthorized.status).toBe(403);

      const wrongBranch = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${movementId}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchB._id.toString())
        .send({
          receiverName: "Safe Receiver",
          confirmationNote: "Receipt verified",
          idempotencyKey: "confirm-wrong-branch",
        });
      expect(wrongBranch.status).toBe(404);

      const missing = await request(app)
        .post("/api/v1/finance/cash-register/movements/000000000000000000000000/confirm-receiver")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          receiverName: "Safe Receiver",
          confirmationNote: "Receipt verified",
          idempotencyKey: "confirm-missing",
        });
      expect(missing.status).toBe(404);

      const confirmationPayload = {
        receiverName: "Safe Receiver",
        confirmationNote: "Receipt verified",
        idempotencyKey: "confirm-pending-1",
      };
      const [first, second] = await Promise.all([
        request(app)
          .post(`/api/v1/finance/cash-register/movements/${movementId}/confirm-receiver`)
          .set("Authorization", `Bearer ${managerOneToken}`)
          .set("X-Branch-Id", branchA._id.toString())
          .send(confirmationPayload),
        request(app)
          .post(`/api/v1/finance/cash-register/movements/${movementId}/confirm-receiver`)
          .set("Authorization", `Bearer ${managerOneToken}`)
          .set("X-Branch-Id", branchA._id.toString())
          .send(confirmationPayload),
      ]);
      expect([first.status, second.status].sort()).toEqual([200, 201]);

      const invalidName = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${movementId}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          receiverName: "",
          confirmationNote: "",
          idempotencyKey: "confirm-invalid-name",
        });
      expect(invalidName.status).toBe(400);

      const confirmed = await CashRegisterMovement.findById(movementId);
      expect(confirmed.amountPaise).toBe(5000);
      expect(confirmed.destination).toBe("Owner");
      expect(confirmed.reason).toBe("Pending receiver test");
      expect(confirmed.receiverConfirmation.confirmed).toBe(true);
      expect(confirmed.receiverConfirmation.receiverName).toBe("Safe Receiver");
      expect(confirmed.receiverConfirmation.confirmedByUserId.toString()).toBe(managerOneUser._id.toString());
      expect(confirmed.receiverConfirmation.confirmedAt).toBeInstanceOf(Date);

      const reusedKeyMovement = await CashRegisterMovement.create({
        organizationId: org._id,
        branchId: branchA._id,
        dayClosureId: isolatedClosure._id,
        businessDate: confirmationBusinessDate,
        type: "owner_withdrawal",
        amountPaise: 400,
        destination: "Owner",
        reason: "Reused key test",
        receiverConfirmation: { confirmed: false, receiverName: "", confirmedByName: "", confirmationNote: "" },
        createdBy: registerOperatorUser._id,
        idempotencyKey: "move-confirm-reused-key-isolated",
        requestPayloadHash: "isolated-reused-key-confirmation-test",
      });
      const reusedKey = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${reusedKeyMovement._id}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          receiverName: "Reused Key Receiver",
          confirmationNote: "",
          idempotencyKey: "confirm-pending-1",
        });
      expect(reusedKey.status).toBe(409);

      const replay = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${movementId}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send(confirmationPayload);
      expect(replay.status).toBe(200);
      expect(replay.body.isIdempotentReplay).toBe(true);

      const audit = await AuditLog.findOne({
        organizationId: org._id,
        action: "CASH_MOVEMENT_RECEIVER_CONFIRMED",
        entityId: movementId,
      });
      expect(audit).not.toBeNull();
      expect(audit.actorId.toString()).toBe(managerOneUser._id.toString());

      const correctionMovement = await CashRegisterMovement.create({
        organizationId: org._id,
        branchId: branchA._id,
        dayClosureId: isolatedClosure._id,
        businessDate: confirmationBusinessDate,
        type: "owner_withdrawal",
        amountPaise: 2000,
        destination: "Owner",
        reason: "Correction confirmation test",
        receiverConfirmation: { confirmed: false, receiverName: "", confirmedByName: "", confirmationNote: "" },
        createdBy: registerOperatorUser._id,
        idempotencyKey: "move-confirm-correction-isolated",
        requestPayloadHash: "isolated-correction-confirmation-test",
      });
      isolatedClosure.status = "correction_required";
      await isolatedClosure.save();
      const correctionConfirmation = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${correctionMovement._id}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          receiverName: "Correction Receiver",
          confirmationNote: "Correction state",
          idempotencyKey: "confirm-correction-state",
        });
      expect(correctionConfirmation.status).toBe(201);

      const reopenedMovement = await CashRegisterMovement.create({
        organizationId: org._id,
        branchId: branchA._id,
        dayClosureId: isolatedClosure._id,
        businessDate: confirmationBusinessDate,
        type: "owner_withdrawal",
        amountPaise: 1000,
        destination: "Owner",
        reason: "Reopened confirmation test",
        receiverConfirmation: { confirmed: false, receiverName: "", confirmedByName: "", confirmationNote: "" },
        createdBy: registerOperatorUser._id,
        idempotencyKey: "move-confirm-reopened-isolated",
        requestPayloadHash: "isolated-reopened-confirmation-test",
      });
      isolatedClosure.status = "reopened";
      await isolatedClosure.save();
      const reopenedConfirmation = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${reopenedMovement._id}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          receiverName: "Reopened Receiver",
          confirmationNote: "Reopened state",
          idempotencyKey: "confirm-reopened-state",
        });
      expect(reopenedConfirmation.status).toBe(201);

      const submittedMovement = await CashRegisterMovement.create({
        organizationId: org._id,
        branchId: branchA._id,
        dayClosureId: isolatedClosure._id,
        businessDate: confirmationBusinessDate,
        type: "owner_withdrawal",
        amountPaise: 1000,
        destination: "Owner",
        reason: "Submitted confirmation test",
        receiverConfirmation: { confirmed: false, receiverName: "", confirmedByName: "", confirmationNote: "" },
        createdBy: registerOperatorUser._id,
        idempotencyKey: "move-confirm-submitted-isolated",
        requestPayloadHash: "isolated-submitted-confirmation-test",
      });
      isolatedClosure.status = "submitted";
      isolatedClosure.reconciliationResult = "balanced";
      isolatedClosure.submittedBy = managerOneUser._id;
      isolatedClosure.submittedAt = new Date();
      await isolatedClosure.save();
      const submittedConfirmation = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${submittedMovement._id}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          receiverName: "Submitted Receiver",
          confirmationNote: "",
          idempotencyKey: "confirm-submitted-state",
        });
      expect(submittedConfirmation.status).toBe(409);

      isolatedClosure.status = "open";
      isolatedClosure.reconciliationResult = undefined;
      isolatedClosure.submittedBy = null;
      isolatedClosure.submittedAt = null;
      await isolatedClosure.save();

      const auditRollbackMovement = await CashRegisterMovement.create({
        organizationId: org._id,
        branchId: branchA._id,
        dayClosureId: isolatedClosure._id,
        businessDate: confirmationBusinessDate,
        type: "owner_withdrawal",
        amountPaise: 800,
        destination: "Owner",
        reason: "Audit rollback confirmation test",
        receiverConfirmation: { confirmed: false, receiverName: "", confirmedByName: "", confirmationNote: "" },
        createdBy: registerOperatorUser._id,
        idempotencyKey: "move-confirm-audit-rollback-isolated",
        requestPayloadHash: "isolated-audit-rollback-confirmation-test",
      });
      const auditFailure = jest
        .spyOn(AuditLogService.prototype, "createAuditLog")
        .mockRejectedValueOnce(new Error("Audit unavailable"));
      const rollbackConfirmation = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${auditRollbackMovement._id}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          receiverName: "Rollback Receiver",
          confirmationNote: "Audit must roll back",
          idempotencyKey: "confirm-audit-rollback",
        });
      auditFailure.mockRestore();
      expect(rollbackConfirmation.status).toBe(500);
      const rolledBack = await CashRegisterMovement.findById(auditRollbackMovement._id);
      expect(rolledBack.receiverConfirmation.confirmed).toBe(false);

      isolatedClosure.status = "approved";
      isolatedClosure.reconciliationResult = "balanced";
      isolatedClosure.submittedBy = managerOneUser._id;
      isolatedClosure.submittedAt = new Date();
      await isolatedClosure.save();

      const pendingLockedMovement = await CashRegisterMovement.create({
        organizationId: org._id,
        branchId: branchA._id,
        dayClosureId: isolatedClosure._id,
        businessDate: confirmationBusinessDate,
        type: "owner_withdrawal",
        amountPaise: 4000,
        destination: "Owner",
        reason: "Locked confirmation test",
        receiverConfirmation: { confirmed: false, confirmedByName: "", confirmationNote: "" },
        createdBy: registerOperatorUser._id,
        idempotencyKey: "move-confirm-locked-isolated",
        requestPayloadHash: "isolated-locked-confirmation-test",
      });

      const locked = await request(app)
        .post(`/api/v1/finance/cash-register/movements/${pendingLockedMovement._id}/confirm-receiver`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ receiverName: "Another Receiver", idempotencyKey: "confirm-locked" });
      expect(locked.status).toBe(409);

      isolatedClosure.status = "open";
      await isolatedClosure.save();
    });

    it("rejects future business dates for cash-register close", async () => {
      const futureDate = await request(app)
        .post("/api/v1/finance/cash-register/close")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: "2099-12-31",
          physicalCountsPaise: {
            cashPaise: 0,
            cardPaise: 0,
            upiPaise: 0,
            otherPaise: 0,
          },
        });

      expect(futureDate.status).toBe(400);
      expect(futureDate.body.message).toMatch(/future business date/i);
    });

    it("computes drawer math excluding UPI/Expenses/PettyCash, enforces integer-paise /close, and blocks mixed payloads", async () => {
      // Day 1 math:
      // Opening: ₹5,000 (500000 paise)
      // Cash sales: ₹1,500 (150000) (UPI ₹1,500 excluded; voided ₹500 excluded)
      // Cash refunds: ₹200 (20000)
      // Cash movements out: ₹2,000 (200000)
      // Expected closing cash = 500000 + 150000 - 20000 - 200000 = 430000 (₹4,300.00)
      const statusRes = await request(app)
        .get("/api/v1/finance/cash-register/status")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .query({ businessDate: day1 });
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.data.currentClosure.liveCashRegisterSummary).toMatchObject({
        openingCashPaise: 500000,
        cashSalesPaise: 150000,
        cashRefundsPaise: 20000,
        cashMovementsOutPaise: 200000,
        expectedClosingCashPaise: 430000,
      });
      expect(
        statusRes.body.data.currentClosure.nonCashExpectedTotalsPaise.upiPaise
      ).toBe(150000);

      // Mixed payload rejected (400)
      const mixed = await request(app)
        .post("/api/v1/finance/cash-register/close")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day1,
          physicalCountsPaise: { cashPaise: 430000, cardPaise: 0, upiPaise: 150000, otherPaise: 0 },
          physicalCounts: { cash: 4300, card: 0, upi: 1500, other: 0 },
        });
      expect(mixed.status).toBe(400);

      // Submit close (balanced)
      const closeRes = await request(app)
        .post("/api/v1/finance/cash-register/close")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day1,
          physicalCountsPaise: {
            cashPaise: 430000,
            cardPaise: 0,
            upiPaise: 150000,
            otherPaise: 0,
          },
          idempotencyKey: "close-dec1-1",
        });
      expect(closeRes.status).toBe(201);
      expect(closeRes.body.data.status).toBe("submitted");
      expect(closeRes.body.data.reconciliationResult).toBe("balanced");
      expect(closeRes.body.data.cashRegisterSummary.remainingRegisterCashPaise).toBe(430000);

      // Cash movement blocked when status === 'submitted'
      const blockedMove = await request(app)
        .post("/api/v1/finance/cash-register/movements")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day1,
          type: "transfer_to_safe",
          amountPaise: 10000,
          destination: "Safe",
          reason: "Late transfer",
          idempotencyKey: "move-dec1-blocked",
        });
      expect(blockedMove.status).toBe(409);
    });

    it("blocks cash payment, cash void, and cash refund on submitted/approved businessDate while allowing non-cash", async () => {
      // Note: today's businessDate in IST is today; let's open and submit TODAY in IST to test live Date() guards!
      const todayIst = FinanceService.formatDateInTimezone(new Date(), "Asia/Kolkata");

      // If todayIst !== day1, open and submit todayIst (using manager override since day1 is still 'submitted')
      if (todayIst !== day1) {
        const openToday = await request(app)
          .post("/api/v1/finance/cash-register/open")
          .set("Authorization", `Bearer ${managerOneToken}`)
          .set("X-Branch-Id", branchA._id.toString())
          .send({
            businessDate: todayIst,
            physicalOpeningCashPaise: 0,
            managerOverrideReason: "Testing closed-day billing guard on today",
          });
        expect(openToday.status).toBe(201);

        const closeToday = await request(app)
          .post("/api/v1/finance/cash-register/close")
          .set("Authorization", `Bearer ${managerOneToken}`)
          .set("X-Branch-Id", branchA._id.toString())
          .send({
            businessDate: todayIst,
            physicalCountsPaise: { cashPaise: 100000, cardPaise: 0, upiPaise: 0, otherPaise: 0 },
          });
        expect(closeToday.status).toBe(201);
      }

      // Cash payment against locked todayIst must fail with 409
      await expect(
        billingService.recordPayment(
          invoiceDoc._id,
          { amount: 500, method: "cash", idempotencyKey: "pay-locked-cash" },
          org._id,
          branchA._id,
          registerOperatorUser._id
        )
      ).rejects.toMatchObject({ statusCode: 409 });

      // Cash void against locked todayIst must fail with 409
      await expect(
        billingService.voidPayment(
          cashPaymentDoc._id,
          "Test void while closed",
          org._id,
          branchA._id,
          managerOneUser._id
        )
      ).rejects.toMatchObject({ statusCode: 409 });

      // Cash refund settlement against locked todayIst must fail with 409
      await expect(
        refundService.settleRefundCase(
          invoiceDoc._id,
          refundCaseDoc._id.toString(),
          { refundMethod: "cash" },
          org._id,
          branchA._id,
          managerOneUser._id,
          "settle-locked-cash"
        )
      ).rejects.toMatchObject({ statusCode: 409 });

      // Non-cash (UPI) payment on the same locked date is NOT blocked by Main Cash Register
      const upiPay = await billingService.recordPayment(
        invoiceDoc._id,
        { amount: 500, method: "upi", idempotencyKey: "pay-locked-upi-ok" },
        org._id,
        branchA._id,
        registerOperatorUser._id
      );
      expect(upiPay.payment.method).toBe("upi");
      expect(upiPay.payment.status).toBe("completed");
    });
  });

  describe("4. Submitted Correction, Self-Approval Guard, Approved Reopening & Carry-Forward Drift", () => {
    const day1 = "2026-12-01";
    const day3 = "2026-12-03"; // Skips 2026-12-02 (holiday with zero cash activity)
    let day1Id;
    let day3Id;

    it("supports manager return-for-correction, resubmission, non-self approval, and holiday skip carry-forward", async () => {
      const day1Doc = await DayClosure.findOne({
        organizationId: org._id,
        branchId: branchA._id,
        businessDate: day1,
      });
      day1Id = day1Doc._id.toString();

      // Return submitted closure for correction (creates submitted_correction snapshot)
      const retRes = await request(app)
        .post(`/api/v1/finance/day-closure/${day1Id}/return-for-correction`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ reason: "Forgot to record ₹100 safe transfer before closing" });
      expect(retRes.status).toBe(200);
      expect(retRes.body.data.status).toBe("correction_required");
      expect(retRes.body.data.revisionHistory).toHaveLength(1);
      expect(retRes.body.data.revisionHistory[0].revisionType).toBe("submitted_correction");

      // Record late transfer during correction_required
      const lateMove = await request(app)
        .post("/api/v1/finance/cash-register/movements")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day1,
          type: "transfer_to_safe",
          amountPaise: 10000, // ₹100.00
          destination: "Main Safe",
          reason: "Missed evening safe drop",
          idempotencyKey: "move-dec1-correction",
        });
      expect(lateMove.status).toBe(201);

      // Resubmit by managerOne (so we can also test self-approval block on managerOne!)
      const resubmit = await request(app)
        .post("/api/v1/finance/cash-register/close")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day1,
          physicalCountsPaise: {
            cashPaise: 420000, // 430000 - 10000 = 420000
            cardPaise: 0,
            upiPaise: 150000,
            otherPaise: 0,
          },
        });
      expect(resubmit.status).toBe(201);
      expect(resubmit.body.data.status).toBe("submitted");
      expect(resubmit.body.data.cashRegisterSummary.remainingRegisterCashPaise).toBe(420000);

      // Self-approval by managerOne MUST be rejected (403)
      const selfApprove = await request(app)
        .patch(`/api/v1/finance/day-closure/${day1Id}/approve`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ managerNotes: "Self approval attempt" });
      expect(selfApprove.status).toBe(403);

      // Approval by managerTwo succeeds (200)
      const approve = await request(app)
        .patch(`/api/v1/finance/day-closure/${day1Id}/approve`)
        .set("Authorization", `Bearer ${managerTwoToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ managerNotes: "Verified correction and safe transfer" });
      expect(approve.status).toBe(200);
      expect(approve.body.data.status).toBe("approved");

      // Approve todayIst too if it was opened in previous describe so day3 has clean prior state
      const todayIst = FinanceService.formatDateInTimezone(new Date(), "Asia/Kolkata");
      if (todayIst > day1 && todayIst < day3) {
        // Not reachable since today is 2026-12-11 (> day3), so let's verify unresolved check carefully!
      }
    });

    it("handles opening mismatch (preserving prev close), reopened day1 -> carry-forward drift on day3, and drift resolution gate", async () => {
      // First approve todayIst? Wait: todayIst is 2026-12-11 (> day3 "2026-12-03"), so day3 only sees day1 (< day3)!
      // Day 2 (2026-12-02) has NO closure and NO cash activity (shop holiday) -> Day 3 opens cleanly carrying forward Day 1 (₹4,200)!
      const statusDay3 = await request(app)
        .get("/api/v1/finance/cash-register/status")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .query({ businessDate: day3 });
      expect(statusDay3.status).toBe(200);
      expect(statusDay3.body.data.expectedOpeningCashPaise).toBe(420000);
      expect(statusDay3.body.data.unresolvedPreviousClosures).toHaveLength(0);

      // Opening Day 3 with physical ₹4,000 vs expected ₹4,200 requires openingDiscrepancyReason
      const missingOpenReason = await request(app)
        .post("/api/v1/finance/cash-register/open")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day3,
          physicalOpeningCashPaise: 400000,
        });
      expect(missingOpenReason.status).toBe(400);

      const openDay3 = await request(app)
        .post("/api/v1/finance/cash-register/open")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day3,
          physicalOpeningCashPaise: 400000,
          openingDiscrepancyReason: "₹200 short at morning count",
        });
      expect(openDay3.status).toBe(201);
      day3Id = openDay3.body.data.id;
      expect(openDay3.body.data.opening.expectedOpeningCashPaise).toBe(420000);
      expect(openDay3.body.data.opening.physicalOpeningCashPaise).toBe(400000);
      expect(openDay3.body.data.opening.openingDeltaPaise).toBe(-20000);

      // Day 1 approved amount MUST remain untouched (420000)
      const day1Fresh = await DayClosure.findById(day1Id).lean();
      expect(day1Fresh.cashRegisterSummary.remainingRegisterCashPaise).toBe(420000);

      // Now reopen Day 1 (approved -> reopened), record ₹200 owner withdrawal, resubmit & reapprove
      const reopenRes = await request(app)
        .post(`/api/v1/finance/day-closure/${day1Id}/reopen`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ reason: "Owner took ₹200 cash withdrawal at closing that was unlogged" });
      expect(reopenRes.status).toBe(200);
      expect(reopenRes.body.data.status).toBe("reopened");
      expect(reopenRes.body.data.revisionHistory).toHaveLength(2);
      expect(reopenRes.body.data.revisionHistory[1].revisionType).toBe("approved_reopen");

      const ownerMove = await request(app)
        .post("/api/v1/finance/cash-register/movements")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day1,
          type: "owner_withdrawal",
          amountPaise: 20000,
          destination: "Owner",
          reason: "Owner evening withdrawal",
          idempotencyKey: "move-dec1-owner-200",
        });
      expect(ownerMove.status).toBe(201);

      const resubmitDay1 = await request(app)
        .post("/api/v1/finance/cash-register/close")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day1,
          physicalCountsPaise: {
            cashPaise: 400000, // Now remaining cash is 400000 (was 420000!)
            cardPaise: 0,
            upiPaise: 150000,
            otherPaise: 0,
          },
        });
      expect(resubmitDay1.status).toBe(201);

      const reapproveDay1 = await request(app)
        .patch(`/api/v1/finance/day-closure/${day1Id}/approve`)
        .set("Authorization", `Bearer ${managerTwoToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ managerNotes: "Reapproved after owner withdrawal recorded" });
      expect(reapproveDay1.status).toBe(200);

      // Check Day 3: opening NOT silently overwritten, and carryForwardDrift flagged!
      const day3After = await DayClosure.findById(day3Id).lean();
      expect(day3After.opening.expectedOpeningCashPaise).toBe(420000); // Preserved!
      expect(day3After.carryForwardDrift).toMatchObject({
        hasUnresolvedDrift: true,
        sourceBusinessDate: day1,
        originalExpectedOpeningPaise: 420000,
        revisedPreviousRemainingPaise: 400000,
        driftDeltaPaise: -20000,
        resolved: false,
      });

      // Close Day 3 (starting from its physical opening 400000, no sales/movements -> expected 400000, physical 400000 -> closingCashDeltaPaise = 0!)
      const closeDay3 = await request(app)
        .post("/api/v1/finance/cash-register/close")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: day3,
          physicalCountsPaise: { cashPaise: 400000, cardPaise: 0, upiPaise: 0, otherPaise: 0 },
        });
      expect(closeDay3.status).toBe(201);
      expect(closeDay3.body.data.cashRegisterSummary.closingCashDeltaPaise).toBe(0);
      expect(closeDay3.body.data.opening.openingDeltaPaise).toBe(-20000); // Opening diff kept separate!

      // Approve Day 3 must be BLOCKED (409) until drift is resolved
      const blockedApprove3 = await request(app)
        .patch(`/api/v1/finance/day-closure/${day3Id}/approve`)
        .set("Authorization", `Bearer ${managerTwoToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ managerNotes: "Try approving before drift resolved" });
      expect(blockedApprove3.status).toBe(409);

      // Resolve drift -> preserves original & revised values
      const resolveRes = await request(app)
        .post(`/api/v1/finance/day-closure/${day3Id}/resolve-drift`)
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          resolutionNote:
            "Verified Day 1 owner ₹200 withdrawal explains Day 3 morning ₹200 opening difference.",
        });
      expect(resolveRes.status).toBe(200);
      expect(resolveRes.body.data.carryForwardDrift.hasUnresolvedDrift).toBe(false);
      expect(resolveRes.body.data.carryForwardDrift.resolved).toBe(true);
      expect(resolveRes.body.data.carryForwardDrift.originalExpectedOpeningPaise).toBe(420000);
      expect(resolveRes.body.data.carryForwardDrift.revisedPreviousRemainingPaise).toBe(400000);

      // Now Day 3 can be approved (200)
      const approve3 = await request(app)
        .patch(`/api/v1/finance/day-closure/${day3Id}/approve`)
        .set("Authorization", `Bearer ${managerTwoToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({ managerNotes: "Approved after drift resolution" });
      expect(approve3.status).toBe(200);
      expect(approve3.body.data.status).toBe("approved");

      // Verify audit logs were created for initialize, open, movement, close, return, reopen, drift resolution
      const auditCount = await AuditLog.countDocuments({
        organizationId: org._id,
        action: {
          $in: [
            AUDIT_ACTIONS.CASH_REGISTER_INITIALIZED,
            AUDIT_ACTIONS.CASH_REGISTER_OPENED,
            AUDIT_ACTIONS.CASH_MOVEMENT_RECORDED,
            AUDIT_ACTIONS.CASH_REGISTER_CLOSED,
            AUDIT_ACTIONS.CASH_CLOSURE_RETURNED_FOR_CORRECTION,
            AUDIT_ACTIONS.CASH_REGISTER_REOPENED,
            AUDIT_ACTIONS.CARRY_FORWARD_DRIFT_RESOLVED,
            AUDIT_ACTIONS.FINANCE_RECONCILED,
          ],
        },
      });
      expect(auditCount).toBeGreaterThanOrEqual(8);
    });

    it("enforces manager override when opening after an unclosed gap day with cash activity", async () => {
      // Seed cash payment on unclosed 2026-12-04 in Branch A
      await Payment.create({
        organizationId: org._id,
        branchId: branchA._id,
        invoiceId: new mongoose.Types.ObjectId(),
        customerId: new mongoose.Types.ObjectId(),
        paymentNumber: "PAY-GAP-DEC4",
        amount: 700,
        method: "cash",
        type: "payment",
        status: "completed",
        recordedBy: registerOperatorUser._id,
        paymentDate: new Date("2026-12-04T06:00:00.000Z"),
      });

      // Operator without finance.edit gets 403 trying to open 2026-12-05
      const opBlocked = await request(app)
        .post("/api/v1/finance/cash-register/open")
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: "2026-12-05",
          physicalOpeningCashPaise: 470000,
        });
      expect(opBlocked.status).toBe(403);

      // Manager with finance.edit + mandatory managerOverrideReason succeeds (201) with warning flag
      const mgrOpen = await request(app)
        .post("/api/v1/finance/cash-register/open")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          businessDate: "2026-12-05",
          physicalOpeningCashPaise: 470000,
          openingDiscrepancyReason: "Includes ₹700 unclosed cash from Dec 4",
          managerOverrideReason: "Staff left early on Dec 4; manager verified drawer on Dec 5",
        });
      expect(mgrOpen.status).toBe(201);
      expect(mgrOpen.body.data.opening.unresolvedPreviousWarning).toBe(true);
      expect(mgrOpen.body.data.opening.managerOverrideReason).toMatch(/Dec 4/);
    });
  });

  describe("5. Legacy /day-closure API Compatibility", () => {
    it("continues accepting legacy decimal-INR POST /day-closure on a branch without mixing paise fields", async () => {
      // Initialize Branch B via legacy POST /day-closure directly (without /initialize or /open)
      const legacyMixed = await request(app)
        .post("/api/v1/finance/day-closure")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchB._id.toString())
        .send({
          businessDate: "2026-12-01",
          physicalCounts: { cash: 0, card: 0, upi: 0, other: 0 },
          physicalCountsPaise: { cashPaise: 0, cardPaise: 0, upiPaise: 0, otherPaise: 0 },
        });
      expect(legacyMixed.status).toBe(400);

      const legacyOk = await request(app)
        .post("/api/v1/finance/day-closure")
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchB._id.toString())
        .send({
          businessDate: "2026-12-01",
          physicalCounts: { cash: 0, card: 0, upi: 0, other: 0 },
        });
      expect(legacyOk.status).toBe(201);
      expect(legacyOk.body.data.status).toBe("submitted");
      expect(legacyOk.body.data.reconciliationResult).toBe("balanced");
    });
  });

  describe("6. Audited Opening Cash Correction", () => {
    const createOpeningCorrectionFixture = async ({
      organizationId = org._id,
      branchId = branchA._id,
      branchTimezone = "Asia/Kolkata",
      sourceBusinessDate = "2026-12-16",
      currentBusinessDate = "2026-12-17",
      currentStatus = "open",
      staleBusinessDate = "",
    } = {}) => {
      const stalePreviousClosure = await DayClosure.create({
        organizationId,
        branchId,
        businessDate:
          staleBusinessDate ||
          new Date(
            new Date(`${currentBusinessDate}T00:00:00.000Z`).getTime() -
              4 * 24 * 60 * 60 * 1000
          )
            .toISOString()
            .slice(0, 10),
        branchTimezone,
        status: "approved",
        reconciliationResult: "balanced",
        submittedBy: managerOneUser._id,
        submittedAt: new Date("2026-12-14T18:00:00.000Z"),
        approvedBy: managerOneUser._id,
        approvedAt: new Date("2026-12-14T18:30:00.000Z"),
        opening: {
          isInitialSetup: false,
          expectedOpeningCashPaise: 0,
          physicalOpeningCashPaise: 0,
          openingDeltaPaise: 0,
          openedBy: managerOneUser._id,
          openedAt: new Date("2026-12-14T03:00:00.000Z"),
        },
        cashRegisterSummary: {
          openingCashPaise: 0,
          cashSalesPaise: 717600,
          cashRefundsPaise: 0,
          cashMovementsOutPaise: 0,
          expectedClosingCashPaise: 717600,
          physicalClosingCashPaise: 717600,
          closingCashDeltaPaise: 0,
          remainingRegisterCashPaise: 717600,
        },
      });

      const sourceClosure = await DayClosure.create({
        organizationId,
        branchId,
        businessDate: sourceBusinessDate,
        branchTimezone,
        status: "approved",
        reconciliationResult: "balanced",
        submittedBy: managerOneUser._id,
        submittedAt: new Date("2026-12-16T18:00:00.000Z"),
        approvedBy: managerOneUser._id,
        approvedAt: new Date("2026-12-16T18:30:00.000Z"),
        opening: {
          isInitialSetup: false,
          previousClosureId: stalePreviousClosure._id,
          expectedOpeningCashPaise: 0,
          physicalOpeningCashPaise: 0,
          openingDeltaPaise: 0,
          openedBy: managerOneUser._id,
          openedAt: new Date("2026-12-16T03:00:00.000Z"),
        },
        cashRegisterSummary: {
          openingCashPaise: 0,
          cashSalesPaise: 700000,
          cashRefundsPaise: 0,
          cashMovementsOutPaise: 0,
          expectedClosingCashPaise: 700000,
          physicalClosingCashPaise: 700000,
          closingCashDeltaPaise: 0,
          remainingRegisterCashPaise: 700000,
        },
      });

      const currentClosureData = {
        organizationId,
        branchId,
        businessDate: currentBusinessDate,
        branchTimezone,
        status: currentStatus,
        reconciliationResult:
          currentStatus === "open" ? undefined : "balanced",
        opening: {
          isInitialSetup: false,
          previousClosureId: stalePreviousClosure._id,
          expectedOpeningCashPaise: 717600,
          physicalOpeningCashPaise: 717600,
          openingDeltaPaise: 0,
          openedBy: registerOperatorUser._id,
          openedAt: new Date("2026-12-17T03:00:00.000Z"),
        },
        carryForwardDrift: {
          hasUnresolvedDrift: true,
          sourceClosureId: sourceClosure._id,
          sourceBusinessDate: sourceBusinessDate,
          originalExpectedOpeningPaise: 717600,
          revisedPreviousRemainingPaise: 700000,
          driftDeltaPaise: -17600,
          detectedAt: new Date("2026-12-17T03:00:00.000Z"),
          resolved: false,
        },
      };

      if (currentStatus !== "open") {
        currentClosureData.submittedBy = registerOperatorUser._id;
        currentClosureData.submittedAt = new Date(
          "2026-12-17T18:00:00.000Z"
        );
      }
      if (currentStatus === "approved") {
        currentClosureData.approvedBy = managerOneUser._id;
        currentClosureData.approvedAt = new Date(
          "2026-12-17T18:30:00.000Z"
        );
      }

      const currentClosure = await DayClosure.create(currentClosureData);
      return { sourceClosure, currentClosure };
    };

    it("manager can correct an open register, preserve original values, and resolve matching drift", async () => {
      const { sourceClosure, currentClosure } =
        await createOpeningCorrectionFixture({
          staleBusinessDate: "2026-11-27",
        });

      const correction = await request(app)
        .post(
          `/api/v1/finance/day-closure/${currentClosure._id}/correct-opening`
        )
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          correctedOpeningCashPaise: 700000,
          correctionReason:
            "Corrected to the Dec 16 approved remaining cash.",
        });

      expect(correction.status).toBe(200);
      expect(correction.body.data.opening).toMatchObject({
        previousClosureId: sourceClosure._id.toString(),
        expectedOpeningCashPaise: 700000,
        physicalOpeningCashPaise: 700000,
        openingDeltaPaise: 0,
      });

      const history =
        correction.body.data.opening.correctionHistory;
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        originalExpectedOpeningCashPaise: 717600,
        originalPhysicalOpeningCashPaise: 717600,
        originalOpeningDeltaPaise: 0,
        correctedExpectedOpeningCashPaise: 700000,
        correctedPhysicalOpeningCashPaise: 700000,
        correctedOpeningDeltaPaise: 0,
        sourceClosureId: sourceClosure._id.toString(),
        reason: "Corrected to the Dec 16 approved remaining cash.",
      });
      expect(history[0].correctedBy).toBe(managerOneUser._id.toString());
      expect(history[0].correctedAt).toBeTruthy();

      expect(correction.body.data.carryForwardDrift).toMatchObject({
        hasUnresolvedDrift: false,
        resolved: true,
        resolutionNote:
          "Opening corrected to approved previous closure 2026-12-16 remaining cash: Corrected to the Dec 16 approved remaining cash.",
      });

      const sourceFresh = await DayClosure.findById(sourceClosure._id).lean();
      expect(sourceFresh.cashRegisterSummary.remainingRegisterCashPaise).toBe(
        700000
      );

      const audit = await AuditLog.findOne({
        organizationId: org._id,
        entityId: currentClosure._id.toString(),
        action: AUDIT_ACTIONS.CASH_REGISTER_OPENING_CORRECTED,
      }).lean();
      expect(audit).toBeTruthy();

      const retry = await request(app)
        .post(
          `/api/v1/finance/day-closure/${currentClosure._id}/correct-opening`
        )
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          correctedOpeningCashPaise: 700000,
          correctionReason:
            "Corrected to the Dec 16 approved remaining cash.",
        });
      expect(retry.status).toBe(200);
      expect(retry.body.data.opening.correctionHistory).toHaveLength(1);

      const auditCount = await AuditLog.countDocuments({
        organizationId: org._id,
        entityId: currentClosure._id.toString(),
        action: AUDIT_ACTIONS.CASH_REGISTER_OPENING_CORRECTED,
      });
      expect(auditCount).toBe(1);
    });

    it("rejects a blank correction reason", async () => {
      const { currentClosure } = await createOpeningCorrectionFixture({
        sourceBusinessDate: "2031-01-01",
        currentBusinessDate: "2031-01-02",
      });

      const rejected = await request(app)
        .post(
          `/api/v1/finance/day-closure/${currentClosure._id}/correct-opening`
        )
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          correctedOpeningCashPaise: 700000,
          correctionReason: "   ",
        });

      expect(rejected.status).toBe(400);
      expect(rejected.body.message).toMatch(/correction reason/i);
    });

    it("does not partially update opening or drift when correction fails", async () => {
      const { currentClosure } = await createOpeningCorrectionFixture({
        sourceBusinessDate: "2032-01-01",
        currentBusinessDate: "2032-01-02",
      });

      const rejected = await request(app)
        .post(
          `/api/v1/finance/day-closure/${currentClosure._id}/correct-opening`
        )
        .set("Authorization", `Bearer ${managerOneToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          correctedOpeningCashPaise: 699999,
          correctionReason: "Attempted incorrect opening correction.",
        });

      expect(rejected.status).toBe(400);

      const unchanged = await DayClosure.findById(currentClosure._id).lean();
      expect(unchanged.opening).toMatchObject({
        expectedOpeningCashPaise: 717600,
        physicalOpeningCashPaise: 717600,
        openingDeltaPaise: 0,
      });
      expect(unchanged.opening.correctionHistory).toHaveLength(0);
      expect(unchanged.carryForwardDrift).toMatchObject({
        hasUnresolvedDrift: true,
        resolved: false,
        resolutionNote: "",
      });
    });

    it("rejects a user without finance.edit", async () => {
      const { currentClosure } = await createOpeningCorrectionFixture({
        sourceBusinessDate: "2030-01-01",
        currentBusinessDate: "2030-01-02",
      });

      const rejected = await request(app)
        .post(
          `/api/v1/finance/day-closure/${currentClosure._id}/correct-opening`
        )
        .set("Authorization", `Bearer ${registerOperatorToken}`)
        .set("X-Branch-Id", branchA._id.toString())
        .send({
          correctedOpeningCashPaise: 700000,
          correctionReason: "Corrected to approved remaining cash.",
        });

      expect(rejected.status).toBe(403);
    });

    it("rejects submitted and approved closures", async () => {
      const submitted = await createOpeningCorrectionFixture({
        sourceBusinessDate: "2026-12-20",
        currentBusinessDate: "2026-12-21",
        currentStatus: "submitted",
        staleBusinessDate: "2026-11-28",
      });
      const approved = await createOpeningCorrectionFixture({
        sourceBusinessDate: "2026-12-22",
        currentBusinessDate: "2026-12-23",
        currentStatus: "approved",
        staleBusinessDate: "2026-11-29",
      });

      for (const fixture of [submitted, approved]) {
        const rejected = await request(app)
          .post(
            `/api/v1/finance/day-closure/${fixture.currentClosure._id}/correct-opening`
          )
          .set("Authorization", `Bearer ${managerOneToken}`)
          .set("X-Branch-Id", branchA._id.toString())
          .send({
            correctedOpeningCashPaise: 700000,
            correctionReason: "Corrected to approved remaining cash.",
          });

        expect(rejected.status).toBe(409);
      }
    });

    it("rejects cross-branch and cross-organization closures", async () => {
      const branchFixture = await createOpeningCorrectionFixture({
        branchId: branchB._id,
        branchTimezone: "America/New_York",
        sourceBusinessDate: "2026-12-24",
        currentBusinessDate: "2026-12-25",
      });

      const otherOrg = await Organization.create({
        name: "Opening Correction Other Org",
      });
      const otherBranch = await Branch.create({
        name: "Opening Correction Other Branch",
        organizationId: otherOrg._id,
        timezone: "Asia/Kolkata",
      });
      const orgFixture = await createOpeningCorrectionFixture({
        organizationId: otherOrg._id,
        branchId: otherBranch._id,
        sourceBusinessDate: "2026-12-26",
        currentBusinessDate: "2026-12-27",
      });

      for (const fixture of [branchFixture, orgFixture]) {
        const rejected = await request(app)
          .post(
            `/api/v1/finance/day-closure/${fixture.currentClosure._id}/correct-opening`
          )
          .set("Authorization", `Bearer ${managerOneToken}`)
          .set("X-Branch-Id", branchA._id.toString())
          .send({
            correctedOpeningCashPaise: 700000,
            correctionReason: "Corrected to approved remaining cash.",
          });

        expect(rejected.status).toBe(404);
      }
    });
  });
});
