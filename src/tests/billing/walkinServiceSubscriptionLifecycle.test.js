import { describe, expect, it, beforeAll, afterAll, beforeEach, jest } from "@jest/globals";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import app from "../../../app.mjs";
import { getIsolatedTestMongoUri } from "../testSetup.js";
import { env } from "../../config/env.js";
import { User } from "../../models/users/user.model.js";
import { Role } from "../../models/roles/role.model.js";
import { Permission } from "../../models/permissions/permission.model.js";
import { Organization } from "../../models/organizations/organization.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { Service } from "../../models/services/service.model.js";
import { ServiceCategory } from "../../models/services/serviceCategory.model.js";
import { Product } from "../../models/inventory/product.model.js";
import { StockBalance } from "../../models/inventory/stockBalance.model.js";
import { StockMovement } from "../../models/inventory/stockMovement.model.js";
import { StockReservation } from "../../models/inventory/stockReservation.model.js";
import { Subscription } from "../../models/subscriptions/subscription.model.js";
import { SubscriptionPlan } from "../../models/subscriptions/subscriptionPlan.model.js";
import { SubscriptionUsage } from "../../models/subscriptions/subscriptionUsage.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { Payment } from "../../models/billing/payment.model.js";
import { SmsService } from "../../services/notifications/sms.service.js";

describe("Walk-in Service Single Selection & Subscription Deduction/Reversal Lifecycle", () => {
  jest.setTimeout(45000);
  let orgId, branchId, userToken, customer, service, product, subPlan;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    const testUri = getIsolatedTestMongoUri("checkout_queue_test");
    await mongoose.connect(testUri);
    await Invoice.syncIndexes();

    const org = await Organization.create({
      name: "Walkin Sub Org",
      slug: `walkin-sub-${Date.now()}`,
      status: "active",
    });
    orgId = org._id;

    const branch = await Branch.create({
      name: "Main Branch",
      organizationId: orgId,
      code: `WB-${Date.now()}`,
      isActive: true,
    });
    branchId = branch._id;

    const perms = [
      "billing.checkout",
      "billing.view",
      "billing.cancel",
      "billing.void",
      "payments.receive",
      "payments.view",
      "payments.refund",
    ];
    const permDocs = await Promise.all(
      perms.map((name) =>
        Permission.findOneAndUpdate(
          { name },
          { name, module: "Billing", action: name, description: name },
          { upsert: true, returnDocument: "after" },
        ),
      ),
    );

    const role = await Role.create({
      name: `cashier_walkin_${Date.now()}`,
      organizationId: orgId,
      permissions: permDocs.map((p) => p._id),
    });

    const user = await User.create({
      name: "Cashier Walkin",
      username: `cashier_w_${Date.now()}`,
      email: `cashier_w_${Date.now()}@test.com`,
      phone: `+9198711${Math.floor(10000 + Math.random() * 90000)}`,
      password: "Password@123",
      role: role._id,
      organizationId: orgId,
      status: "active",
      hasOrgWideAccess: false,
      branchAccess: [{ branchId, branchName: "Main Branch", isActive: true }],
    });

    userToken = jwt.sign(
      { id: user._id.toString(), role: role.name, organizationId: orgId.toString() },
      env.JWT_SECRET,
      { expiresIn: "1h" },
    );

    customer = await Customer.create({
      name: "Walkin Customer",
      phone: "+919876500111",
      organizationId: orgId,
      homeBranchId: branchId,
      status: "active",
    });

    const cat = await ServiceCategory.create({ name: "Hair", organizationId: orgId });
    service = await Service.create({
      name: "Classic Haircut",
      categoryId: cat._id,
      duration: 30,
      pricing: { basePrice: 500 },
      organizationId: orgId,
      status: "active",
    });

    product = await Product.create({
      organizationId: orgId,
      name: "Hair Serum",
      sku: `SERUM-${Date.now()}`,
      category: "Haircare",
      stockUnit: "bottle",
      costPrice: 100,
      sellingPrice: 300,
      usageType: "retail_sale",
      status: "active",
    });

    await StockBalance.create({
      organizationId: orgId,
      branchId,
      productId: product._id,
      onHand: 50,
      allocated: 0,
      available: 50,
    });

    subPlan = await SubscriptionPlan.create({
      organizationId: orgId,
      name: "Haircut 2-Pack",
      code: `HC2-${Date.now()}`,
      suggestedPrice: 900,
      validityMonths: 3,
      entitlements: [{ serviceId: service._id, quantity: 2 }],
      isActive: true,
    });
  });

  beforeEach(async () => {
    await StockBalance.updateOne(
      { organizationId: orgId, branchId, productId: product._id },
      { $set: { onHand: 50, allocated: 0, available: 50 } },
    );
  });

  afterAll(async () => {
    if (orgId) {
      await SubscriptionUsage.deleteMany({ organizationId: orgId });
      await Subscription.deleteMany({ organizationId: orgId });
      await SubscriptionPlan.deleteMany({ organizationId: orgId });
      await Payment.deleteMany({ organizationId: orgId });
      await Invoice.deleteMany({ organizationId: orgId });
      await StockMovement.deleteMany({ organizationId: orgId });
      await StockReservation.deleteMany({ organizationId: orgId });
      await StockBalance.deleteMany({ organizationId: orgId });
      await Product.deleteMany({ organizationId: orgId });
      await Service.deleteMany({ organizationId: orgId });
      await ServiceCategory.deleteMany({ organizationId: orgId });
      await Customer.deleteMany({ organizationId: orgId });
      await User.deleteMany({ organizationId: orgId });
      await Role.deleteMany({ organizationId: orgId });
      await Branch.deleteMany({ organizationId: orgId });
      await Organization.deleteMany({ _id: orgId });
    }
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.connection.close();
  });

  async function createSubscriptionWithBalance(remainingQty = 2) {
    return Subscription.create({
      organizationId: orgId,
      branchId,
      payerCustomerId: customer._id,
      customerId: customer._id,
      subscriptionCode: `SUB-W-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      planId: subPlan._id,
      price: 900,
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 30 * 86400000),
      members: [
        {
          customerId: customer._id,
          status: "active",
          permittedBranchIds: [branchId],
          entitlements: [
            {
              serviceId: service._id,
              serviceName: service.name,
              totalQuantity: remainingQty,
              usedQuantity: 0,
              remainingQuantity: remainingQty,
            },
          ],
        },
      ],
      entitlements: [
        {
          serviceId: service._id,
          serviceName: service.name,
          totalQuantity: remainingQty,
          usedQuantity: 0,
          remainingQuantity: remainingQty,
        },
      ],
    });
  }

  it("rejects walk-in service quantity > 1 and duplicate serviceId entries", async () => {
    const qtyRes = await request(app)
      .post("/api/v1/billing/invoices")
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({
        branchId: branchId.toString(),
        customerId: customer._id.toString(),
        serviceLines: [{ serviceId: service._id.toString(), quantity: 2 }],
      });
    expect(qtyRes.status).toBe(400);

    const dupRes = await request(app)
      .post("/api/v1/billing/invoices")
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({
        branchId: branchId.toString(),
        customerId: customer._id.toString(),
        serviceLines: [
          { serviceId: service._id.toString(), quantity: 1 },
          { serviceId: service._id.toString(), quantity: 1 },
        ],
      });
    expect(dupRes.status).toBe(400);
  });

  it("deducts subscription session on zero-due finalization and restores it when invoice is cancelled", async () => {
    const sub = await createSubscriptionWithBalance(1);

    // 1. Draft creation: covered walk-in service does not deduct quota yet
    const draftRes = await request(app)
      .post("/api/v1/billing/invoices")
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({
        branchId: branchId.toString(),
        customerId: customer._id.toString(),
        serviceLines: [
          {
            serviceId: service._id.toString(),
            quantity: 1,
            appliedSubscriptionId: sub._id.toString(),
          },
        ],
      });
    expect(draftRes.status).toBe(201);
    expect(draftRes.body.data.payableAmount).toBe(0);
    const invoiceId = draftRes.body.data._id;

    let subState = await Subscription.findById(sub._id);
    expect(subState.entitlements[0].remainingQuantity).toBe(1);

    // 2. Request OTP & finalize zero-due invoice: deducts 1 session & marks exhausted
    let capturedOtp = null;
    const smsSpy = jest.spyOn(SmsService.prototype, "sendOtpSMS").mockImplementation(async (p) => {
      capturedOtp = p.otp;
      return { success: true, devMode: true };
    });
    const otpReq = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`)
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({});
    expect(otpReq.status).toBe(200);
    smsSpy.mockRestore();

    const finRes = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/finalize`)
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({ challengeId: otpReq.body.data.challengeId, otpCode: capturedOtp });
    expect(finRes.status).toBe(200);
    expect(finRes.body.data.paymentStatus).toBe("paid");

    subState = await Subscription.findById(sub._id);
    expect(subState.status).toBe("exhausted");
    expect(subState.entitlements[0].usedQuantity).toBe(1);
    expect(subState.entitlements[0].remainingQuantity).toBe(0);
    expect(subState.members[0].entitlements[0].remainingQuantity).toBe(0);

    const usagesAfterFinalize = await SubscriptionUsage.find({
      subscriptionId: sub._id,
      subscriptionInvoiceId: invoiceId,
      isReversed: false,
    });
    expect(usagesAfterFinalize).toHaveLength(1);

    // 3. Cancel finalized invoice: reverses usage & restores session back to active (1 remaining)
    const cancelRes = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/cancel`)
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({ reason: "Customer cancelled walk-in checkout" });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.status).toBe("cancelled");

    subState = await Subscription.findById(sub._id);
    expect(subState.status).toBe("active");
    expect(subState.entitlements[0].usedQuantity).toBe(0);
    expect(subState.entitlements[0].remainingQuantity).toBe(1);
    expect(subState.members[0].status).toBe("active");
    expect(subState.members[0].entitlements[0].remainingQuantity).toBe(1);

    const activeUsagesAfterCancel = await SubscriptionUsage.find({
      subscriptionId: sub._id,
      subscriptionInvoiceId: invoiceId,
      isReversed: false,
    });
    expect(activeUsagesAfterCancel).toHaveLength(0);
  });

  it("deducts on payment for mixed invoice (covered walk-in service + retail product) and restores on payment void", async () => {
    const sub = await createSubscriptionWithBalance(2);

    const draftRes = await request(app)
      .post("/api/v1/billing/invoices")
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({
        branchId: branchId.toString(),
        customerId: customer._id.toString(),
        serviceLines: [
          {
            serviceId: service._id.toString(),
            quantity: 1,
            appliedSubscriptionId: sub._id.toString(),
          },
        ],
        productLines: [{ productId: product._id.toString(), quantity: 1 }],
      });
    expect(draftRes.status).toBe(201);
    const invoiceId = draftRes.body.data._id;
    const payable = draftRes.body.data.payableAmount;
    expect(payable).toBe(300);

    let capturedOtp = null;
    const smsSpy = jest.spyOn(SmsService.prototype, "sendOtpSMS").mockImplementation(async (p) => {
      capturedOtp = p.otp;
      return { success: true, devMode: true };
    });
    const otpReq = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`)
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({});
    expect(otpReq.status).toBe(200);
    smsSpy.mockRestore();

    const finMixRes = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/finalize`)
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({ challengeId: otpReq.body.data.challengeId, otpCode: capturedOtp });
    expect(finMixRes.status).toBe(200);

    const payRes = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/payments`)
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({ amount: payable, paymentMethod: "cash" });
    expect(payRes.status).toBe(201);
    const paymentId = payRes.body.data.payment._id;

    let subState = await Subscription.findById(sub._id);
    expect(subState.entitlements[0].usedQuantity).toBe(1);
    expect(subState.entitlements[0].remainingQuantity).toBe(1);

    // Void payment -> covered service usage is reversed immediately & quota re-added
    const voidRes = await request(app)
      .post(`/api/v1/billing/payments/${paymentId}/void`)
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({ reason: "Payment voided by cashier" });
    expect(voidRes.status).toBe(200);

    subState = await Subscription.findById(sub._id);
    expect(subState.entitlements[0].usedQuantity).toBe(0);
    expect(subState.entitlements[0].remainingQuantity).toBe(2);

    // Cancelling the now-unpaid invoice is idempotent and does not over-restore quota
    const cancelRes = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/cancel`)
      .set("Authorization", `Bearer ${userToken}`)
      .set("X-Branch-Id", branchId.toString())
      .send({ reason: "Cancel after voiding payment" });
    expect(cancelRes.status).toBe(200);

    subState = await Subscription.findById(sub._id);
    expect(subState.entitlements[0].usedQuantity).toBe(0);
    expect(subState.entitlements[0].remainingQuantity).toBe(2);
  });
});
