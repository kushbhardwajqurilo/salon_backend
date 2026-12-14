import { afterEach, describe, expect, it, jest } from "@jest/globals";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { billingService } from "../../services/billing/billing.service.js";
import { Payment } from "../../models/billing/payment.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";

const hashPayload = (invoiceId, amount, method) =>
  crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        invoiceId: invoiceId.toString(),
        amount,
        method,
      }),
    )
    .digest("hex");

describe("BillingService payment idempotency replay branch isolation", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("rejects a cross-branch replay in the pre-transaction replay path without loading invoice data", async () => {
    const orgId = new mongoose.Types.ObjectId();
    const branchA = new mongoose.Types.ObjectId();
    const branchB = new mongoose.Types.ObjectId();
    const invoiceId = new mongoose.Types.ObjectId();
    const payment = {
      _id: new mongoose.Types.ObjectId(),
      organizationId: orgId,
      branchId: branchA,
      invoiceId,
      requestPayloadHash: hashPayload(invoiceId, 500, "cash"),
    };

    jest.spyOn(Payment, "findOne").mockResolvedValue(payment);
    const invoiceSpy = jest.spyOn(Invoice, "findOne");

    await expect(
      billingService.recordPayment(
        invoiceId,
        { amount: 500, method: "cash", idempotencyKey: "cross-branch-pre" },
        orgId,
        branchB,
        new mongoose.Types.ObjectId(),
      ),
    ).rejects.toMatchObject({ statusCode: 400 });

    expect(invoiceSpy).not.toHaveBeenCalled();
  });

  it("allows a same-branch replay in the pre-transaction replay path", async () => {
    const orgId = new mongoose.Types.ObjectId();
    const branchId = new mongoose.Types.ObjectId();
    const invoiceId = new mongoose.Types.ObjectId();
    const payment = {
      _id: new mongoose.Types.ObjectId(),
      organizationId: orgId,
      branchId,
      invoiceId,
      requestPayloadHash: hashPayload(invoiceId, 500, "cash"),
    };
    const invoice = {
      _id: invoiceId,
      organizationId: orgId,
      branchId,
      amountPaid: 500,
      amountDue: 1400,
    };

    jest.spyOn(Payment, "findOne").mockResolvedValue(payment);
    jest.spyOn(Invoice, "findOne").mockResolvedValue(invoice);

    const result = await billingService.recordPayment(
      invoiceId,
      { amount: 500, method: "cash", idempotencyKey: "same-branch-pre" },
      orgId,
      branchId,
      new mongoose.Types.ObjectId(),
    );

    expect(result.isIdempotentReplay).toBe(true);
    expect(result.payment).toBe(payment);
  });

  it("rejects a cross-branch replay in the in-transaction replay path without loading invoice data", async () => {
    const orgId = new mongoose.Types.ObjectId();
    const branchA = new mongoose.Types.ObjectId();
    const branchB = new mongoose.Types.ObjectId();
    const invoiceId = new mongoose.Types.ObjectId();
    const racePayment = {
      _id: new mongoose.Types.ObjectId(),
      organizationId: orgId,
      branchId: branchA,
      invoiceId,
      requestPayloadHash: hashPayload(invoiceId, 500, "cash"),
    };

    jest
      .spyOn(Payment, "findOne")
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(racePayment),
      }));
    jest.spyOn(billingService, "executeTransaction").mockImplementation(
      async (callback) => callback({}),
    );
    const invoiceSpy = jest.spyOn(Invoice, "findOne");

    await expect(
      billingService.recordPayment(
        invoiceId,
        { amount: 500, method: "cash", idempotencyKey: "cross-branch-race" },
        orgId,
        branchB,
        new mongoose.Types.ObjectId(),
      ),
    ).rejects.toMatchObject({ statusCode: 400 });

    expect(invoiceSpy).not.toHaveBeenCalled();
  });

  it("allows a same-branch replay in the in-transaction replay path", async () => {
    const orgId = new mongoose.Types.ObjectId();
    const branchId = new mongoose.Types.ObjectId();
    const invoiceId = new mongoose.Types.ObjectId();
    const racePayment = {
      _id: new mongoose.Types.ObjectId(),
      organizationId: orgId,
      branchId,
      invoiceId,
      requestPayloadHash: hashPayload(invoiceId, 500, "cash"),
    };
    const invoice = {
      _id: invoiceId,
      organizationId: orgId,
      branchId,
      amountPaid: 500,
      amountDue: 1400,
    };

    jest
      .spyOn(Payment, "findOne")
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => ({
        session: jest.fn().mockResolvedValue(racePayment),
      }));
    jest.spyOn(billingService, "executeTransaction").mockImplementation(
      async (callback) => callback({}),
    );
    jest.spyOn(Invoice, "findOne").mockImplementation(() => ({
      session: jest.fn().mockResolvedValue(invoice),
    }));

    const result = await billingService.recordPayment(
      invoiceId,
      { amount: 500, method: "cash", idempotencyKey: "same-branch-race" },
      orgId,
      branchId,
      new mongoose.Types.ObjectId(),
    );

    expect(result.isIdempotentReplay).toBe(true);
    expect(result.payment).toBe(racePayment);
  });
});
