import { describe, expect, it, beforeEach, afterEach, jest } from "@jest/globals";
import mongoose from "mongoose";
import { SubscriptionService } from "../../services/subscriptions/subscription.service.js";
import { SubscriptionCancellationOperation } from "../../models/subscriptions/subscriptionCancellationOperation.model.js";
import { membershipService } from "../../services/memberships/membership.service.js";

const makeChain = (value) => ({
  select: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  session: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(value),
  then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
});

describe("SubscriptionService.cancelSubscription with fromRefundCase (combined invoice)", () => {
  const orgId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const invoiceId = new mongoose.Types.ObjectId();
  const subId = new mongoose.Types.ObjectId();
  const subLineId = new mongoose.Types.ObjectId();
  const refundCaseId = new mongoose.Types.ObjectId();
  const mockSession = { id: "mock-session" };

  let originalReadyStateDescriptor;
  let service;
  let subDoc;
  let invoiceDoc;
  let paymentsList;
  let settledCasesList;
  let usagesList;
  let subModelMock;
  let invoiceModelMock;
  let paymentModelMock;
  let refundCaseModelMock;
  let usageModelMock;

  beforeEach(() => {
    jest.clearAllMocks();
    originalReadyStateDescriptor = Object.getOwnPropertyDescriptor(
      mongoose.connection,
      "readyState",
    );
    Object.defineProperty(mongoose.connection, "readyState", {
      configurable: true,
      get: () => 1,
    });

    subDoc = {
      _id: subId,
      organizationId: orgId,
      invoiceId,
      subscriptionCode: "SUB-COMB-001",
      status: "active",
      cancellationStatus: "none",
      members: [
        {
          customerId: new mongoose.Types.ObjectId(),
          status: "active",
          entitlements: [{ usedQuantity: 0, remainingQuantity: 4, totalQuantity: 4 }],
        },
      ],
      entitlements: [],
      notes: "",
      permittedBranchIds: [],
    };
    invoiceDoc = {
      _id: invoiceId,
      invoiceNumber: "INV-COMB-001",
      paymentStatus: "partially_refunded",
      amountPaid: 1000, // ₹1,000 product remains paid on combined invoice!
    };
    paymentsList = [
      { amount: 6000, status: "completed", type: "payment" },
      { amount: -5000, status: "completed", type: "refund" },
    ];
    settledCasesList = [
      {
        _id: refundCaseId,
        allocations: [{ lineId: subLineId, allocatedAmountPaise: 500000 }],
      },
    ];
    usagesList = [];

    subModelMock = {
      findOneAndUpdate: jest.fn().mockReturnValue(
        makeChain({ ...subDoc, status: "cancelled" }),
      ),
    };
    invoiceModelMock = {
      findOne: jest.fn().mockReturnValue(makeChain(invoiceDoc)),
    };
    paymentModelMock = {
      find: jest.fn().mockReturnValue(makeChain(paymentsList)),
    };
    refundCaseModelMock = {
      find: jest.fn().mockReturnValue(makeChain(settledCasesList)),
    };
    usageModelMock = {
      find: jest.fn().mockReturnValue(makeChain(usagesList)),
    };
    const appointmentModelMock = {
      find: jest.fn().mockReturnValue(makeChain([])),
    };
    const customerModelMock = {
      findOne: jest.fn().mockReturnValue(makeChain(null)),
      findOneAndUpdate: jest.fn().mockReturnValue(makeChain(null)),
    };
    const challengeModelMock = {
      find: jest.fn().mockReturnValue(makeChain([])),
      updateMany: jest.fn().mockReturnValue(makeChain({ modifiedCount: 0 })),
    };

    jest.spyOn(mongoose, "model").mockImplementation((name) => {
      if (name === "Subscription") return subModelMock;
      if (name === "Invoice") return invoiceModelMock;
      if (name === "Payment") return paymentModelMock;
      if (name === "RefundCase") return refundCaseModelMock;
      if (name === "SubscriptionUsage") return usageModelMock;
      if (name === "Appointment") return appointmentModelMock;
      if (name === "Customer") return customerModelMock;
      if (name === "SubscriptionConsumptionChallenge") return challengeModelMock;
      throw new Error(`Unexpected mongoose.model(${name})`);
    });

    jest.spyOn(SubscriptionCancellationOperation, "findOne").mockReturnValue(
      makeChain(null),
    );
    jest
      .spyOn(SubscriptionCancellationOperation.prototype, "save")
      .mockResolvedValue(true);
    jest
      .spyOn(membershipService, "syncUnbilledAppointmentsForCustomer")
      .mockResolvedValue(undefined);

    service = new SubscriptionService(
      {
        model: subModelMock,
        findOne: jest.fn().mockResolvedValue(subDoc),
      },
      {},
      {},
      {},
      {},
      { create: jest.fn().mockResolvedValue(true) },
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalReadyStateDescriptor) {
      Object.defineProperty(
        mongoose.connection,
        "readyState",
        originalReadyStateDescriptor,
      );
    }
  });

  it("cancels an unused subscription refunded from a combined invoice even when other lines remain paid", async () => {
    const result = await service.cancelSubscription(
      subId,
      orgId,
      userId,
      "Refunding subscription only",
      {
        session: mockSession,
        idempotencyKey: `REFUND_CASE_SUB:${refundCaseId}:${subId}`,
        fromRefundCase: {
          refundCaseId,
          invoiceId,
          lineId: subLineId,
          allocatedAmountPaise: 500000,
          lineNetPaidPaise: 500000,
        },
      },
    );

    expect(result.status).toBe("cancelled");
    expect(subModelMock.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("rejects cancellation when refund allocation does not cover the full subscription line", async () => {
    refundCaseModelMock.find.mockReturnValue(
      makeChain([
        {
          _id: refundCaseId,
          allocations: [{ lineId: subLineId, allocatedAmountPaise: 250000 }],
        },
      ]),
    );

    await expect(
      service.cancelSubscription(subId, orgId, userId, "Partial sub refund", {
        session: mockSession,
        fromRefundCase: {
          refundCaseId,
          invoiceId,
          lineId: subLineId,
          allocatedAmountPaise: 250000,
          lineNetPaidPaise: 500000,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(subModelMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("rejects cancellation via refund when the subscription has already been consumed (does not trigger Rule B)", async () => {
    usageModelMock.find.mockReturnValue(
      makeChain([{ _id: new mongoose.Types.ObjectId(), isReversed: false }]),
    );

    await expect(
      service.cancelSubscription(subId, orgId, userId, "Consumed sub refund", {
        session: mockSession,
        fromRefundCase: {
          refundCaseId,
          invoiceId,
          lineId: subLineId,
          allocatedAmountPaise: 500000,
          lineNetPaidPaise: 500000,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(subModelMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("still rejects standalone manual cancellation when invoice has remaining collected payment", async () => {
    await expect(
      service.cancelSubscription(subId, orgId, userId, "Manual cancel", {
        session: mockSession,
      }),
    ).rejects.toThrow(/Cannot cancel a paid or partially paid subscription/i);
    expect(subModelMock.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
