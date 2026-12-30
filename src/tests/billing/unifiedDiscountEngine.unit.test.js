import { describe, expect, it, beforeEach, afterEach, jest } from "@jest/globals";
import mongoose from "mongoose";
import { BillingService } from "../../services/billing/billing.service.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { AuditLog } from "../../models/audit/auditLog.model.js";

function makeLine(overrides = {}) {
  const unitPrice = overrides.unitPrice ?? 1000;
  const quantity = overrides.quantity ?? 1;
  const lineTotal = overrides.lineTotal ?? unitPrice * quantity;
  return {
    _id: new mongoose.Types.ObjectId(),
    lineType: "service",
    serviceType: "custom",
    name: overrides.name || "Service",
    duration: 30,
    quantity,
    unitPrice,
    lineTotal,
    isCoveredBySubscription: false,
    subscriptionCoveredAmount: 0,
    isDiscountedByMembership: false,
    membershipDiscountAmount: 0,
    appliedDiscounts: [],
    lineDiscountTotal: 0,
    allocatedInvoiceDiscount: 0,
    discountAmount: 0,
    customerPayable: lineTotal,
    toObject() {
      return {
        ...this,
        appliedDiscounts: (this.appliedDiscounts || []).map((d) =>
          d.toObject ? d.toObject() : { ...d },
        ),
      };
    },
    ...overrides,
  };
}

function makeInvoiceDoc(overrides = {}) {
  const lines = overrides.lines || [makeLine({ name: "Haircut", unitPrice: 600 }), makeLine({ name: "Color", unitPrice: 600 })];
  return {
    _id: new mongoose.Types.ObjectId(),
    organizationId: new mongoose.Types.ObjectId(),
    branchId: new mongoose.Types.ObjectId(),
    invoiceNumber: "INV-UNIT-001",
    status: "draft",
    paymentStatus: "unpaid",
    isDeleted: false,
    __v: 0,
    lines,
    appliedDiscounts: [],
    discountHistory: [],
    subtotal: 1200,
    subscriptionCoveredAmount: 0,
    lineDiscountsTotal: 0,
    invoiceDiscountsTotal: 0,
    loyaltyDiscountAmount: 0,
    discountTotal: 0,
    grossPayable: 1200,
    payableAmount: 1200,
    amountPaid: 0,
    amountDue: 1200,
    createdBy: new mongoose.Types.ObjectId(),
    createdAt: new Date("2026-12-01T10:00:00Z"),
    updatedAt: new Date("2026-12-01T10:00:00Z"),
    ...overrides,
  };
}

describe("Unified Invoice Discount Engine — Unit & Regression Tests", () => {
  let service;

  beforeEach(() => {
    service = new BillingService();
    jest.spyOn(AuditLog.prototype, "save").mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("1. Post-Benefit & Post-Loyalty Invoice-Level Discounts", () => {
    it("calculates 10% invoice-level discount on ₹800 post-benefit payable (NOT ₹1,200 or ₹1,000)", async () => {
      // Spec example:
      // Original: ₹1,200 (2 lines x ₹600)
      // Membership: -₹100 (₹50 each)
      // Existing manual discount: -₹100 (pre_loyalty)
      // Loyalty redemption: -₹200
      // Current payable: ₹800
      // New 10% invoice discount -> ₹80 -> Updated payable: ₹720
      const lineA = makeLine({
        name: "Haircut",
        unitPrice: 600,
        isDiscountedByMembership: true,
        membershipDiscountAmount: 50,
      });
      const lineB = makeLine({
        name: "Color",
        unitPrice: 600,
        isDiscountedByMembership: true,
        membershipDiscountAmount: 50,
      });
      const existingManualId = new mongoose.Types.ObjectId();
      const invoice = makeInvoiceDoc({
        lines: [lineA, lineB],
        appliedDiscounts: [
          {
            discountId: existingManualId,
            name: "Existing Manual",
            discountLevel: "invoice",
            discountType: "fixed",
            enteredValue: 100,
            calculatedAmount: 100,
            reason: "Prior courtesy",
            calculationBasis: "pre_loyalty",
            appliedAt: new Date("2026-12-01T10:01:00Z"),
          },
        ],
        loyaltyDiscountAmount: 200,
        subtotal: 1200,
        invoiceDiscountsTotal: 100,
        discountTotal: 400,
        grossPayable: 800,
        payableAmount: 800,
        amountDue: 800,
      });

      jest.spyOn(Invoice, "findOne").mockResolvedValue(invoice);
      let capturedSet = null;
      jest.spyOn(Invoice, "findOneAndUpdate").mockImplementation(async (_q, update) => {
        capturedSet = update.$set;
        return { ...invoice, ...capturedSet, __v: 1 };
      });

      const result = await service.applyInvoiceDiscount(
        invoice._id,
        {
          discountLevel: "invoice",
          name: "New 10% Post-Loyalty",
          discountType: "percentage",
          enteredValue: 10,
          reason: "Manager follow-up discount",
        },
        invoice.organizationId,
        invoice.branchId,
        new mongoose.Types.ObjectId(),
      );

      expect(result.historyEntry.calculatedAmount).toBe(80);
      expect(capturedSet.invoiceDiscountsTotal).toBe(180); // 100 existing + 80 new
      expect(capturedSet.discountTotal).toBe(480); // 100 membership + 100 manual + 200 loyalty + 80 new
      expect(capturedSet.payableAmount).toBe(720);
      expect(capturedSet.amountDue).toBe(720);

      // Loyalty was applied exactly once and never altered
      const newDisc = capturedSet.appliedDiscounts[1];
      expect(newDisc.calculationBasis).toBe("post_loyalty");
      expect(newDisc.calculatedAmount).toBe(80);

      // Sum of line payables reconciles exactly with header payableAmount
      const sumPayable = Number(
        capturedSet.lines.reduce((s, l) => s + l.customerPayable, 0).toFixed(2),
      );
      expect(sumPayable).toBe(720);
      expect(capturedSet.lines[0].customerPayable).toBe(360);
      expect(capturedSet.lines[1].customerPayable).toBe(360);
    });

    it("clamps fixed invoice-level discount to remaining post-loyalty payable and never goes negative", () => {
      const lines = [
        makeLine({ name: "Service A", unitPrice: 500, membershipDiscountAmount: 100, isDiscountedByMembership: true }),
      ];
      const invDiscounts = [
        {
          discountId: new mongoose.Types.ObjectId(),
          discountLevel: "invoice",
          discountType: "fixed",
          enteredValue: 500,
          calculatedAmount: 0,
          calculationBasis: "post_loyalty",
          appliedAt: new Date("2026-12-01T10:05:00Z"),
        },
      ];

      // 500 - 100 membership - 150 loyalty = 250 remaining -> fixed 500 clamped to 250
      const res = service.recalculateInvoiceFinancials(lines, invDiscounts, 150, 0);
      expect(invDiscounts[0].calculatedAmount).toBe(250);
      expect(res.loyaltyDiscountAmount).toBe(150);
      expect(res.invoiceDiscountsTotal).toBe(250);
      expect(res.discountTotal).toBe(500);
      expect(res.payableAmount).toBe(0);
      expect(lines[0].customerPayable).toBe(0);
    });

    it("does not dump proportional rounding remainder onto a zero-remaining last line", () => {
      const line1 = makeLine({ name: "A", unitPrice: 100 });
      const line2 = makeLine({ name: "B", unitPrice: 100 });
      const line3 = makeLine({
        name: "Fully Discounted",
        unitPrice: 100,
        appliedDiscounts: [
          {
            discountId: new mongoose.Types.ObjectId(),
            discountLevel: "line",
            discountType: "fixed",
            enteredValue: 100,
            calculatedAmount: 100,
            calculationBasis: "pre_loyalty",
          },
        ],
      });

      const invDiscounts = [
        {
          discountId: new mongoose.Types.ObjectId(),
          discountLevel: "invoice",
          discountType: "fixed",
          enteredValue: 10,
          calculatedAmount: 0,
          calculationBasis: "pre_loyalty",
        },
      ];

      const res = service.recalculateInvoiceFinancials([line1, line2, line3], invDiscounts, 0, 0);
      expect(res.payableAmount).toBe(190);
      expect(line1.allocatedInvoiceDiscount).toBe(5);
      expect(line2.allocatedInvoiceDiscount).toBe(5);
      expect(line3.allocatedInvoiceDiscount).toBe(0);
      expect(line3.customerPayable).toBe(0);
    });
  });

  describe("2. Selected-Items Discounts & Non-Selected Isolation", () => {
    it("applies 10% selected-lines discount only to selected lines and leaves non-selected unchanged", async () => {
      const haircut = makeLine({ name: "Haircut", unitPrice: 300 });
      const color = makeLine({ name: "Hair colour", unitPrice: 500 });
      const facial = makeLine({ name: "Facial", unitPrice: 200 });
      const manicure = makeLine({ name: "Manicure", unitPrice: 400 }); // Non-selected

      const invoice = makeInvoiceDoc({
        lines: [haircut, color, facial, manicure],
        subtotal: 1400,
        grossPayable: 1400,
        payableAmount: 1400,
        amountDue: 1400,
      });

      jest.spyOn(Invoice, "findOne").mockResolvedValue(invoice);
      let capturedSet = null;
      jest.spyOn(Invoice, "findOneAndUpdate").mockImplementation(async (_q, update) => {
        capturedSet = update.$set;
        return { ...invoice, ...capturedSet, __v: 1 };
      });

      const result = await service.applyInvoiceDiscount(
        invoice._id,
        {
          discountLevel: "selected_lines",
          lineIds: [haircut._id, color._id, facial._id],
          name: "Selected 10%",
          discountType: "percentage",
          enteredValue: 10,
          reason: "Bundle discount",
        },
        invoice.organizationId,
        invoice.branchId,
        new mongoose.Types.ObjectId(),
      );

      expect(result.historyEntry.calculatedAmount).toBe(100); // 10% of 1000
      expect(capturedSet.payableAmount).toBe(1300);
      expect(capturedSet.lines[0].customerPayable).toBe(270);
      expect(capturedSet.lines[1].customerPayable).toBe(450);
      expect(capturedSet.lines[2].customerPayable).toBe(180);
      expect(capturedSet.lines[3].customerPayable).toBe(400); // Untouched
      expect(capturedSet.lines[3].lineDiscountTotal).toBe(0);
    });

    it("clamps fixed selected-lines discount to post-membership & post-loyalty remaining payable", async () => {
      const lineA = makeLine({
        name: "Haircut",
        unitPrice: 500,
        isDiscountedByMembership: true,
        membershipDiscountAmount: 100, // net 400
      });
      const lineB = makeLine({
        name: "Facial",
        unitPrice: 500,
        isDiscountedByMembership: false,
        membershipDiscountAmount: 0, // net 500
      });
      // Total post-membership = 900; loyalty = 180 (20%) -> A gets 80 (rem 320), B gets 100 (rem 400)
      // Total remaining payable = 720
      const invoice = makeInvoiceDoc({
        lines: [lineA, lineB],
        subtotal: 1000,
        loyaltyDiscountAmount: 180,
        discountTotal: 280,
        grossPayable: 720,
        payableAmount: 720,
        amountDue: 720,
      });

      jest.spyOn(Invoice, "findOne").mockResolvedValue(invoice);
      let capturedSet = null;
      jest.spyOn(Invoice, "findOneAndUpdate").mockImplementation(async (_q, update) => {
        capturedSet = update.$set;
        return { ...invoice, ...capturedSet, __v: 1 };
      });

      // Request fixed ₹900 (> remaining ₹720) -> MUST clamp to ₹720 (320 on A, 400 on B)
      const result = await service.applyInvoiceDiscount(
        invoice._id,
        {
          discountLevel: "selected_lines",
          lineIds: [lineA._id, lineB._id],
          discountType: "fixed",
          enteredValue: 900,
          reason: "Over-balance clamp test",
        },
        invoice.organizationId,
        invoice.branchId,
        new mongoose.Types.ObjectId(),
      );

      expect(result.historyEntry.calculatedAmount).toBe(720);
      expect(capturedSet.payableAmount).toBe(0);
      expect(capturedSet.loyaltyDiscountAmount).toBeUndefined(); // unchanged on invoice doc
      expect(capturedSet.lines[0].lineDiscountTotal).toBe(320);
      expect(capturedSet.lines[0].customerPayable).toBe(0);
      expect(capturedSet.lines[1].lineDiscountTotal).toBe(400);
      expect(capturedSet.lines[1].customerPayable).toBe(0);
    });

    it("excludes zero-payable lines from selected_lines allocation and rejects when all selected are zero-payable", async () => {
      const zeroLine = makeLine({
        name: "Already Free",
        unitPrice: 200,
        appliedDiscounts: [
          {
            discountId: new mongoose.Types.ObjectId(),
            discountLevel: "line",
            discountType: "fixed",
            enteredValue: 200,
            calculatedAmount: 200,
            calculationBasis: "pre_loyalty",
          },
        ],
      });
      const paidLine = makeLine({ name: "Paid Service", unitPrice: 500 });

      const invoice = makeInvoiceDoc({
        lines: [zeroLine, paidLine],
        subtotal: 700,
        lineDiscountsTotal: 200,
        discountTotal: 200,
        payableAmount: 500,
        amountDue: 500,
      });

      jest.spyOn(Invoice, "findOne").mockResolvedValue(invoice);
      let capturedSet = null;
      jest.spyOn(Invoice, "findOneAndUpdate").mockImplementation(async (_q, update) => {
        capturedSet = update.$set;
        return { ...invoice, ...capturedSet, __v: 1 };
      });

      // Only zero-payable line selected -> rejected
      await expect(
        service.applyInvoiceDiscount(
          invoice._id,
          {
            discountLevel: "selected_lines",
            lineIds: [zeroLine._id],
            discountType: "percentage",
            enteredValue: 10,
            reason: "Should fail",
          },
          invoice.organizationId,
          invoice.branchId,
          new mongoose.Types.ObjectId(),
        ),
      ).rejects.toThrow(/no remaining payable balance/i);

      // Mix of zero-payable + paid line -> allocates strictly to paidLine
      const result = await service.applyInvoiceDiscount(
        invoice._id,
        {
          discountLevel: "selected_lines",
          lineIds: [zeroLine._id, paidLine._id],
          discountType: "percentage",
          enteredValue: 10,
          reason: "Mixed selection",
        },
        invoice.organizationId,
        invoice.branchId,
        new mongoose.Types.ObjectId(),
      );

      expect(result.historyEntry.calculatedAmount).toBe(50);
      expect(result.historyEntry.allocations).toHaveLength(1);
      expect(result.historyEntry.allocations[0].lineId.toString()).toBe(paidLine._id.toString());
      expect(capturedSet.payableAmount).toBe(450);
    });
  });

  describe("3. Chronological Stacking, Legacy Invoices & Guards", () => {
    it("applies post-loyalty invoice discount then selected-line discount chronologically", () => {
      const lineA = makeLine({ name: "A", unitPrice: 500 });
      const lineB = makeLine({ name: "B", unitPrice: 500 });
      const t1 = new Date("2026-12-01T10:01:00Z");
      const t2 = new Date("2026-12-01T10:02:00Z");

      // Loyalty = 200 -> A=400, B=400 (total 800)
      // Step 1 (t1): invoice 10% -> -80 (A=360, B=360, total 720)
      // Step 2 (t2): selected_lines on A 10% -> -36 (A=324, B=360, total 684)
      lineA.appliedDiscounts = [
        {
          discountId: new mongoose.Types.ObjectId(),
          discountLevel: "selected_lines",
          discountType: "percentage",
          enteredValue: 10,
          calculatedAmount: 0,
          calculationBasis: "post_loyalty",
          appliedAt: t2,
        },
      ];
      const invDiscounts = [
        {
          discountId: new mongoose.Types.ObjectId(),
          discountLevel: "invoice",
          discountType: "percentage",
          enteredValue: 10,
          calculatedAmount: 0,
          calculationBasis: "post_loyalty",
          appliedAt: t1,
        },
      ];

      const res = service.recalculateInvoiceFinancials([lineA, lineB], invDiscounts, 200, 0);
      expect(invDiscounts[0].calculatedAmount).toBe(80);
      expect(lineA.appliedDiscounts[0].calculatedAmount).toBe(36);
      expect(res.invoiceDiscountsTotal).toBe(80);
      expect(res.lineDiscountsTotal).toBe(36);
      expect(res.loyaltyDiscountAmount).toBe(200);
      expect(res.payableAmount).toBe(684);
      expect(lineA.customerPayable).toBe(324);
      expect(lineB.customerPayable).toBe(360);
    });

    it("materializes legacy aggregate discount alongside membership and loyalty without double counting", () => {
      const line = makeLine({
        name: "Spa",
        unitPrice: 1000,
        isDiscountedByMembership: true,
        membershipDiscountAmount: 100,
      });
      const invoice = makeInvoiceDoc({
        lines: [line],
        appliedDiscounts: [],
        subtotal: 1000,
        loyaltyDiscountAmount: 200,
        discountTotal: 500, // 100 membership + 200 legacy + 200 loyalty
        payableAmount: 500,
        amountDue: 500,
      });

      service.materializeLegacyDiscountIfNeeded(invoice);
      expect(invoice.appliedDiscounts).toHaveLength(1);
      expect(invoice.appliedDiscounts[0].isLegacy).toBe(true);
      expect(invoice.appliedDiscounts[0].calculationBasis).toBe("pre_loyalty");
      expect(invoice.appliedDiscounts[0].enteredValue).toBe(200);

      const res = service.recalculateInvoiceFinancials(
        invoice.lines,
        invoice.appliedDiscounts,
        invoice.loyaltyDiscountAmount,
        0,
      );
      expect(res.discountTotal).toBe(500);
      expect(res.payableAmount).toBe(500);
    });

    it("rejects discount reducing payable below amountPaid and handles optimistic lock 409 conflict", async () => {
      const line = makeLine({ name: "Haircut", unitPrice: 1000 });
      const invoice = makeInvoiceDoc({
        lines: [line],
        subtotal: 1000,
        payableAmount: 1000,
        amountPaid: 800,
        amountDue: 200,
        paymentStatus: "partially_paid",
      });

      jest.spyOn(Invoice, "findOne").mockResolvedValue(invoice);
      const updateSpy = jest.spyOn(Invoice, "findOneAndUpdate").mockResolvedValue(null);

      // Payment protection rejection
      await expect(
        service.applyInvoiceDiscount(
          invoice._id,
          {
            discountLevel: "invoice",
            discountType: "fixed",
            enteredValue: 300, // payable would be 700 < 800 paid
            reason: "Too high discount",
          },
          invoice.organizationId,
          invoice.branchId,
          new mongoose.Types.ObjectId(),
        ),
      ).rejects.toThrow(/cannot be less than amount already paid/i);
      expect(updateSpy).not.toHaveBeenCalled();

      // Valid discount, but concurrent modification returns null -> 409 Conflict
      await expect(
        service.applyInvoiceDiscount(
          invoice._id,
          {
            discountLevel: "invoice",
            discountType: "fixed",
            enteredValue: 100, // payable 900 >= 800 paid
            reason: "Concurrent discount",
          },
          invoice.organizationId,
          invoice.branchId,
          new mongoose.Types.ObjectId(),
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
    });

    it("rejects duplicate discount values when percentage > 100 or non-positive", async () => {
      const invoice = makeInvoiceDoc();
      await expect(
        service.applyInvoiceDiscount(
          invoice._id,
          {
            discountLevel: "invoice",
            discountType: "percentage",
            enteredValue: 120,
            reason: "Invalid percentage",
          },
          invoice.organizationId,
          invoice.branchId,
          new mongoose.Types.ObjectId(),
        ),
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        service.applyInvoiceDiscount(
          invoice._id,
          {
            discountLevel: "invoice",
            discountType: "fixed",
            enteredValue: 0,
            reason: "Zero discount",
          },
          invoice.organizationId,
          invoice.branchId,
          new mongoose.Types.ObjectId(),
        ),
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it("preserves calculationBasis and recalculates accurately when modifying/removing a post-loyalty discount", async () => {
      const line = makeLine({ name: "Treatment", unitPrice: 1000 });
      const postDiscId = new mongoose.Types.ObjectId();
      const invoice = makeInvoiceDoc({
        lines: [line],
        subtotal: 1000,
        loyaltyDiscountAmount: 200,
        appliedDiscounts: [
          {
            discountId: postDiscId,
            name: "Post-Loyalty 10%",
            discountLevel: "invoice",
            discountType: "percentage",
            enteredValue: 10,
            calculatedAmount: 80,
            reason: "Initial post-loyalty discount",
            calculationBasis: "post_loyalty",
            appliedAt: new Date("2026-12-01T10:05:00Z"),
          },
        ],
        invoiceDiscountsTotal: 80,
        discountTotal: 280,
        payableAmount: 720,
        amountDue: 720,
      });

      jest.spyOn(Invoice, "findOne").mockResolvedValue(invoice);
      let capturedSet = null;
      jest.spyOn(Invoice, "findOneAndUpdate").mockImplementation(async (_q, update) => {
        capturedSet = update.$set;
        return { ...invoice, ...capturedSet, __v: 1 };
      });

      // Modify 10% -> 25% of ₹800 post-loyalty = ₹200 -> payable ₹600
      const modResult = await service.modifyInvoiceDiscount(
        invoice._id,
        postDiscId,
        { enteredValue: 25, reason: "Approved increase" },
        invoice.organizationId,
        invoice.branchId,
        new mongoose.Types.ObjectId(),
      );
      expect(modResult.historyEntry.calculatedAmount).toBe(200);
      expect(capturedSet.payableAmount).toBe(600);
      expect(capturedSet.discountTotal).toBe(400); // 200 loyalty + 200 discount

      // Remove discount -> payable restored to ₹800
      const remResult = await service.removeInvoiceDiscount(
        invoice._id,
        postDiscId,
        { reason: "Removed discount" },
        invoice.organizationId,
        invoice.branchId,
        new mongoose.Types.ObjectId(),
      );
      expect(remResult.historyEntry.calculatedAmount).toBe(80);
      expect(capturedSet.payableAmount).toBe(800);
      expect(capturedSet.discountTotal).toBe(200); // loyalty preserved once
    });
  });
});
