import { describe, expect, it, beforeEach, jest } from "@jest/globals";
import mongoose from "mongoose";
import { Appointment } from "../../../src/models/appointments/appointment.model.js";
import { Invoice } from "../../../src/models/billing/invoice.model.js";
import { Payment } from "../../../src/models/billing/payment.model.js";
import { RefundCase } from "../../../src/models/billing/refundCase.model.js";
import { ScopeLock } from "../../../src/models/incentives/scopeLock.model.js";
import { refundService } from "../../../src/services/billing/refund.service.js";
import { previewRefundSchema } from "../../../src/validation/billing/billing.validation.js";

const mockLeanChain = (value) => ({
  select: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  session: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(value),
});

describe("Refund Foundation (Isolated Unit Verification)", () => {
  const orgId = new mongoose.Types.ObjectId();
  const otherOrgId = new mongoose.Types.ObjectId();
  const branchId = new mongoose.Types.ObjectId();
  const otherBranchId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const line1Id = new mongoose.Types.ObjectId();
  const line2Id = new mongoose.Types.ObjectId();

  const makeInvoice = (overrides = {}) => ({
    _id: new mongoose.Types.ObjectId(),
    organizationId: orgId,
    branchId,
    invoiceNumber: "INV-20261126-0001",
    status: "finalized",
    paymentStatus: "paid",
    payableAmount: 1000,
    loyaltyDiscountAmount: 0,
    lines: [
      {
        _id: line1Id,
        lineType: "product",
        name: "Shampoo",
        quantity: 2,
        returnedQuantity: 0,
        customerPayable: 600,
      },
      {
        _id: line2Id,
        lineType: "service",
        name: "Haircut",
        quantity: 1,
        returnedQuantity: 0,
        customerPayable: 400,
      },
    ],
    ...overrides,
  });

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it("1. Finalized Paid invoice is eligible when refundable balance exists", async () => {
    const invoice = makeInvoice();
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
    jest.spyOn(Payment, "find").mockReturnValue(
      mockLeanChain([{ amount: 1000, type: "payment", status: "completed" }])
    );
    jest.spyOn(RefundCase, "find").mockReturnValue(mockLeanChain([]));

    const ctx = await refundService.getRefundContext(invoice._id, orgId, branchId);

    expect(ctx.eligibility.isEligible).toBe(true);
    expect(ctx.eligibility.reasonCode).toBe("ELIGIBLE");
    expect(ctx.summary.refundableBalancePaise).toBe(100000);
    expect(ctx.summary.derivedRefundStatus).toBe("none");
  });

  it("fully returned invoice items remain ineligible after a later payment", () => {
    const invoice = makeInvoice({
      paymentStatus: "paid",
      lines: [
        {
          _id: line1Id,
          lineType: "membership",
          quantity: 1,
          returnedQuantity: 1,
        },
      ],
    });

    const eligibility = refundService._evaluateEligibility({
      invoice,
      completedPaymentsPaise: 12000000,
      pendingReservedPaise: 0,
      refundableBalancePaise: 6000000,
    });

    expect(eligibility).toMatchObject({
      isEligible: false,
      reasonCode: "ALL_ITEMS_RETURNED",
    });
  });

  it("2. Draft, unpaid, partially paid, and cancelled invoices are rejected", async () => {
    for (const [overrides, expectedCode] of [
      [{ status: "draft", paymentStatus: "unpaid" }, "DRAFT_INVOICE"],
      [{ status: "cancelled", paymentStatus: "unpaid" }, "CANCELLED_INVOICE"],
      [{ status: "finalized", paymentStatus: "unpaid" }, "UNPAID_INVOICE"],
      [{ status: "finalized", paymentStatus: "partially_paid" }, "PARTIALLY_PAID_INVOICE"],
    ]) {
      const invoice = makeInvoice(overrides);
      jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
      jest.spyOn(Payment, "find").mockReturnValue(mockLeanChain([]));
      jest.spyOn(RefundCase, "find").mockReturnValue(mockLeanChain([]));

      const ctx = await refundService.getRefundContext(invoice._id, orgId, branchId);
      expect(ctx.eligibility.isEligible).toBe(false);
      expect(ctx.eligibility.reasonCode).toBe(expectedCode);

      await expect(
        refundService.previewRefund(
          invoice._id,
          { refundMode: "financial_only", requestedAmountPaise: 10000 },
          orgId,
          branchId
        )
      ).rejects.toThrow();
    }
  });

  it("3. Partially refunded invoice remains eligible; fully refunded invoice is ineligible", async () => {
    const invoice = makeInvoice();
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
    jest.spyOn(RefundCase, "find").mockReturnValue(mockLeanChain([]));

    jest.spyOn(Payment, "find").mockReturnValue(
      mockLeanChain([
        { amount: 1000, type: "payment", status: "completed" },
        { amount: -400, type: "refund", status: "completed" },
      ])
    );

    const partialCtx = await refundService.getRefundContext(invoice._id, orgId, branchId);
    expect(partialCtx.eligibility.isEligible).toBe(true);
    expect(partialCtx.summary.refundableBalancePaise).toBe(60000);
    expect(partialCtx.summary.derivedRefundStatus).toBe("partially_refunded");

    jest.spyOn(Payment, "find").mockReturnValue(
      mockLeanChain([
        { amount: 1000, type: "payment", status: "completed" },
        { amount: -1000, type: "refund", status: "completed" },
      ])
    );

    const fullCtx = await refundService.getRefundContext(invoice._id, orgId, branchId);
    expect(fullCtx.eligibility.isEligible).toBe(false);
    expect(fullCtx.eligibility.reasonCode).toBe("FULLY_REFUNDED");
    expect(fullCtx.summary.derivedRefundStatus).toBe("fully_refunded");
  });

  it("4. Pending RefundCase reservations reduce refundable balance and cannot cause over-refunding", async () => {
    const invoice = makeInvoice();
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
    jest.spyOn(Payment, "find").mockReturnValue(
      mockLeanChain([{ amount: 1000, type: "payment", status: "completed" }])
    );
    jest.spyOn(RefundCase, "find").mockReturnValue(
      mockLeanChain([
        {
          _id: new mongoose.Types.ObjectId(),
          refundNumber: "REF-1",
          refundMode: "financial_only",
          requestedAmountPaise: 70000,
          pendingAmountPaise: 70000,
          settledAmountPaise: 0,
          status: "pending",
        },
      ])
    );

    const ctx = await refundService.getRefundContext(invoice._id, orgId, branchId);
    expect(ctx.summary.pendingReservedPaise).toBe(70000);
    expect(ctx.summary.refundableBalancePaise).toBe(30000);
    expect(ctx.summary.derivedRefundStatus).toBe("pending_refund");

    await expect(
      refundService.previewRefund(
        invoice._id,
        { refundMode: "financial_only", requestedAmountPaise: 30001 },
        orgId,
        branchId
      )
    ).rejects.toThrow(/exceeds remaining refundable balance/i);
  });

  it("5. Financial-only and item-linked previews calculate deterministically in paise with loyalty allocation and no DB writes", async () => {
    const invoice = makeInvoice({ loyaltyDiscountAmount: 100, payableAmount: 900 });
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
    jest.spyOn(Payment, "find").mockReturnValue(
      mockLeanChain([{ amount: 900, type: "payment", status: "completed" }])
    );
    jest.spyOn(RefundCase, "find").mockReturnValue(mockLeanChain([]));
    jest.spyOn(mongoose, "startSession").mockResolvedValue({
      withTransaction: jest.fn(async (fn) => fn()),
      endSession: jest.fn().mockResolvedValue(undefined),
    });
    jest.spyOn(RefundCase, "findOne").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(null),
      then: (resolve, reject) => Promise.resolve(null).then(resolve, reject),
    });
    jest.spyOn(ScopeLock, "findOneAndUpdate").mockResolvedValue({});
    const createSpy = jest.spyOn(RefundCase, "create");
    const payCreateSpy = jest.spyOn(Payment, "create");

    const finPreview1 = await refundService.previewRefund(
      invoice._id,
      { refundMode: "financial_only", requestedAmountPaise: 25000 },
      orgId,
      branchId
    );
    const finPreview2 = await refundService.previewRefund(
      invoice._id,
      { refundMode: "financial_only", requestedAmountPaise: 25000 },
      orgId,
      branchId
    );
    expect(finPreview1).toEqual(finPreview2);
    expect(finPreview1.allocations).toEqual([]);
    expect(finPreview1.remainingRefundableBalancePaise).toBe(65000);

    // Loyalty 10000 paise allocated 6000 to line1 (600) and 4000 to line2 (400).
    // Line1 net = 60000 - 6000 = 54000 paise for qty 2 -> 27000 paise for qty 1.
    const itemPreview = await refundService.previewRefund(
      invoice._id,
      {
        refundMode: "item_linked",
        items: [{ lineId: line1Id.toString(), quantity: 1, acceptPhysicalRestock: true }],
      },
      orgId,
      branchId
    );
    expect(itemPreview.totalRefundAmountPaise).toBe(27000);
    expect(itemPreview.allocations[0].loyaltyAllocatedPaise).toBe(6000);
    expect(createSpy).not.toHaveBeenCalled();
    expect(payCreateSpy).not.toHaveBeenCalled();
  });

  it("5b. Does not double-deduct loyalty when line.customerPayable already reflects invoice.payableAmount", async () => {
    const bridalLineId = new mongoose.Types.ObjectId();
    const bleachLineId = new mongoose.Types.ObjectId();
    const beardLineId = new mongoose.Types.ObjectId();
    const invoice = makeInvoice({
      appointmentId: new mongoose.Types.ObjectId(),
      payableAmount: 27687.1,
      loyaltyDiscountAmount: 50,
      lines: [
        {
          _id: bridalLineId,
          lineType: "service",
          name: "Air Brush HD Bridal Make-up",
          quantity: 1,
          returnedQuantity: 0,
          customerPayable: 24000,
        },
        {
          _id: bleachLineId,
          lineType: "service",
          name: "Bleach Oxy Arms",
          quantity: 1,
          returnedQuantity: 0,
          customerPayable: 1195.82,
        },
        {
          _id: beardLineId,
          lineType: "service",
          name: "beard massage",
          quantity: 1,
          returnedQuantity: 0,
          customerPayable: 2491.28,
        },
      ],
    });
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
    jest.spyOn(Payment, "find").mockReturnValue(
      mockLeanChain([{ amount: 27687.1, type: "payment", status: "completed" }]),
    );
    jest.spyOn(RefundCase, "find").mockReturnValue(mockLeanChain([]));
    jest.spyOn(Appointment, "findOne").mockReturnValue(
      mockLeanChain({ status: "completed" }),
    );

    const ctx = await refundService.getRefundContext(invoice._id, orgId, branchId);
    expect(ctx.summary.refundableBalancePaise).toBe(2768710);
    expect(ctx.refundableItems.map((i) => i.loyaltyAllocatedPaise)).toEqual([0, 0, 0]);
    expect(ctx.refundableItems.map((i) => i.maxRefundablePaise)).toEqual([
      2400000,
      119582,
      249128,
    ]);

    const itemPreview = await refundService.previewRefund(
      invoice._id,
      {
        refundMode: "item_linked",
        items: [{ lineId: bridalLineId.toString(), quantity: 1 }],
      },
      orgId,
      branchId,
    );
    expect(itemPreview.totalRefundAmountPaise).toBe(2400000);
    expect(itemPreview.remainingRefundableBalancePaise).toBe(119582 + 249128);
    expect(itemPreview.allocations[0].loyaltyAllocatedPaise).toBe(0);
  });

  it("6. Service lines for completed appointments are eligible for item-linked refunds", async () => {
    const invoice = makeInvoice({ appointmentId: new mongoose.Types.ObjectId() });
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
    jest.spyOn(Payment, "find").mockReturnValue(
      mockLeanChain([{ amount: 1000, type: "payment", status: "completed" }])
    );
    jest.spyOn(RefundCase, "find").mockReturnValue(mockLeanChain([]));
    jest.spyOn(Appointment, "findOne").mockReturnValue(
      mockLeanChain({ status: "completed" }),
    );

    const preview = await refundService.previewRefund(
      invoice._id,
      {
        refundMode: "item_linked",
        items: [{ lineId: line2Id.toString(), quantity: 1 }],
      },
      orgId,
      branchId
    );
    expect(preview.totalRefundAmountPaise).toBe(40000);
    expect(preview.remainingRefundableBalancePaise).toBe(60000);
  });

  it("7. Allows unperformed appointment services only when all remaining service lines are refunded", async () => {
    const secondServiceLineId = new mongoose.Types.ObjectId();
    const invoice = makeInvoice({
      appointmentId: new mongoose.Types.ObjectId(),
      lines: [
        ...makeInvoice().lines,
        {
          _id: secondServiceLineId,
          lineType: "service",
          name: "Shave",
          quantity: 1,
          returnedQuantity: 0,
          customerPayable: 200,
        },
      ],
    });
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
    jest.spyOn(Payment, "find").mockReturnValue(
      mockLeanChain([{ amount: 1000, type: "payment", status: "completed" }]),
    );
    jest.spyOn(RefundCase, "find").mockReturnValue(mockLeanChain([]));
    jest.spyOn(Appointment, "findOne").mockReturnValue(
      mockLeanChain({ status: "cancelled" }),
    );

    jest.spyOn(mongoose, "startSession").mockResolvedValue({
      withTransaction: jest.fn(async (fn) => fn()),
      endSession: jest.fn().mockResolvedValue(undefined),
    });
    jest.spyOn(RefundCase, "findOne").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(null),
      then: (resolve, reject) => Promise.resolve(null).then(resolve, reject),
    });
    jest.spyOn(ScopeLock, "findOneAndUpdate").mockResolvedValue({});
    const createSpy = jest.spyOn(RefundCase, "create");

    await expect(
      refundService.createPendingRefundCase(
        invoice._id,
        {
          refundMode: "item_linked",
          items: [{ lineId: line2Id.toString(), quantity: 1 }],
          reason: "Partial service refund",
          idempotencyKey: "idem-partial-cancelled-1",
        },
        orgId,
        branchId,
        userId,
        "idem-partial-cancelled-1",
      ),
    ).rejects.toThrow(/All remaining service lines must be refunded together/);
    expect(createSpy).not.toHaveBeenCalled();

    const preview = await refundService.previewRefund(
      invoice._id,
      {
        refundMode: "item_linked",
        items: [
          { lineId: line2Id.toString(), quantity: 1 },
          { lineId: secondServiceLineId.toString(), quantity: 1 },
        ],
      },
      orgId,
      branchId,
    );

    expect(preview.allocations).toHaveLength(2);
    expect(preview.totalRefundAmountPaise).toBe(60000);
  });

  it("7. Cross-organization and unauthorized branch access are rejected", async () => {
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(null));
    await expect(
      refundService.getRefundContext(new mongoose.Types.ObjectId(), otherOrgId, branchId)
    ).rejects.toThrow(/Invoice not found/);

    const invoice = makeInvoice();
    jest.spyOn(Invoice, "findOne").mockReturnValue(mockLeanChain(invoice));
    await expect(
      refundService.getRefundContext(invoice._id, orgId, otherBranchId)
    ).rejects.toThrow(/belongs to another branch/);
  });

  it("8. Validation schema and RefundCase idempotency uniqueness index are properly configured", () => {
    const validFin = previewRefundSchema.safeParse({
      params: { id: new mongoose.Types.ObjectId().toString() },
      body: { refundMode: "financial_only", requestedAmountPaise: 5000 },
    });
    expect(validFin.success).toBe(true);

    const invalidFin = previewRefundSchema.safeParse({
      params: { id: new mongoose.Types.ObjectId().toString() },
      body: { refundMode: "financial_only", requestedAmountPaise: -10 },
    });
    expect(invalidFin.success).toBe(false);

    const indexes = RefundCase.schema.indexes();
    const idempIdx = indexes.find(([keys]) => keys.organizationId === 1 && keys.idempotencyKey === 1);
    expect(idempIdx).toBeDefined();
    expect(idempIdx[1].unique).toBe(true);
  });
});
