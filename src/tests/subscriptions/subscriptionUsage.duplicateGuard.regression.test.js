import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
  beforeEach,
  jest,
} from "@jest/globals";
import mongoose from "mongoose";
import { Organization } from "../../models/organizations/organization.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { Service } from "../../models/services/service.model.js";
import { ServiceCategory } from "../../models/services/serviceCategory.model.js";
import { Appointment } from "../../models/appointments/appointment.model.js";
import { Subscription } from "../../models/subscriptions/subscription.model.js";
import { SubscriptionPlan } from "../../models/subscriptions/subscriptionPlan.model.js";
import { SubscriptionUsage } from "../../models/subscriptions/subscriptionUsage.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { billingService } from "../../services/billing/billing.service.js";
import { subscriptionService } from "../../services/subscriptions/subscription.service.js";
import { getIsolatedTestMongoUri } from "../testSetup.js";

describe("SubscriptionUsage Duplicate Guard & Partial Index Regression Suite", () => {
  jest.setTimeout(60000);

  let org;
  let branch;
  let customer;
  let service;
  let plan;
  let testUserId;

  beforeAll(async () => {
    process.env.ALLOW_STANDALONE_TRANSACTION_FALLBACK = "true";
    const testUri = getIsolatedTestMongoUri("sub_listing_test");
    await mongoose.connect(testUri);
    await SubscriptionUsage.syncIndexes();
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  beforeEach(async () => {
    testUserId = new mongoose.Types.ObjectId();

    org = await Organization.create({
      name: "Usage Guard Org",
      slug: `usage-guard-${Date.now()}-${Math.random()}`,
      currency: "INR",
    });

    branch = await Branch.create({
      name: "Main Branch",
      organizationId: org._id,
      slug: `branch-guard-${Date.now()}-${Math.random()}`,
    });

    customer = await Customer.create({
      name: "Priya Sharma",
      phone: `+9198${Math.floor(10000000 + Math.random() * 90000000)}`,
      organizationId: org._id,
      branchId: branch._id,
      homeBranchId: branch._id,
    });

    const category = await ServiceCategory.create({
      name: "Spa Services",
      organizationId: org._id,
      branchId: branch._id,
    });

    service = await Service.create({
      name: "Regular Body Massage",
      pricing: { basePrice: 1500 },
      duration: 30,
      categoryId: category._id,
      organizationId: org._id,
      branchId: branch._id,
    });

    plan = await SubscriptionPlan.create({
      name: "Massage Gold Plan",
      description: "Massage pack",
      suggestedPrice: 2000,
      validityMonths: 6,
      entitlements: [
        {
          serviceId: service._id,
          serviceName: service.name,
          quantity: 3,
        },
      ],
      organizationId: org._id,
      branchId: branch._id,
      isActive: true,
    });
  });

  it("1. Reconciles existing active SubscriptionUsage during recordPayment without double-deducting or throwing E11000 when appointment line lacks subscriptionUsageId", async () => {
    const sub = await Subscription.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      payerCustomerId: customer._id,
      subscriptionCode: `SUB-LEG-${Date.now()}`,
      planId: plan._id,
      price: 2000,
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 86400000 * 180),
      entitlements: [
        {
          serviceId: service._id,
          serviceName: service.name,
          totalQuantity: 3,
          usedQuantity: 1,
          remainingQuantity: 2,
        },
      ],
    });

    const aptServiceId = new mongoose.Types.ObjectId();
    const apt = await Appointment.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      appointmentCode: `APT-LEG-${Date.now()}`,
      startAt: new Date(Date.now() - 7200000),
      endAt: new Date(Date.now() - 3600000),
      appointmentDate: "2026-11-28",
      startTime: "10:00",
      endTime: "11:00",
      bookingType: "walk_in",
      status: "completed",
      services: [
        {
          _id: aptServiceId,
          serviceType: "registered",
          serviceId: service._id,
          name: service.name,
          duration: 30,
          price: 1500,
          appliedSubscriptionId: sub._id,
          isRedeemedViaSubscription: true,
          subscriptionUsageId: null,
        },
        {
          serviceType: "custom",
          serviceId: null,
          name: "Custom Add-on",
          duration: 30,
          price: 2000,
          appliedSubscriptionId: null,
          isRedeemedViaSubscription: false,
          subscriptionUsageId: null,
        },
      ],
      pricing: { subtotal: 3500, discount: 0, total: 3500 },
      subtotal: 3500,
      totalDuration: 60,
      amountDue: 2000,
    });

    const preExistingUsage = await SubscriptionUsage.create({
      organizationId: org._id,
      branchId: branch._id,
      subscriptionId: sub._id,
      customerId: customer._id,
      serviceId: service._id,
      serviceName: service.name,
      quantity: 1,
      verifiedBy: testUserId,
      verificationMethod: "otp",
      appointmentId: apt._id,
      appointmentServiceId: aptServiceId,
      appointmentCode: apt.appointmentCode,
    });

    // Draft created from appointment should hydrate subscriptionUsageId upfront
    const draftInvoice = await billingService.createUnifiedInvoice(
      {
        appointmentId: apt._id,
        branchId: branch._id,
      },
      org._id,
      testUserId,
    );

    const coveredLine = draftInvoice.lines.find(
      (l) => l.appointmentServiceId?.toString() === aptServiceId.toString(),
    );
    expect(coveredLine.isCoveredBySubscription).toBe(true);
    expect(coveredLine.subscriptionUsageId?.toString()).toBe(
      preExistingUsage._id.toString(),
    );

    // Also simulate a legacy pre-existing invoice whose line still had subscriptionUsageId: null
    await Invoice.updateOne(
      { _id: draftInvoice._id, "lines._id": coveredLine._id },
      { $set: { "lines.$.subscriptionUsageId": null } },
    );

    await billingService.finalizeInvoice(
      draftInvoice._id,
      {},
      org._id,
      branch._id,
      testUserId,
    );

    const paymentResult = await billingService.recordPayment(
      draftInvoice._id,
      {
        amount: 2000,
        paymentMethod: "card",
        referenceNote: "",
        idempotencyKey: `PAY-LEG-${Date.now()}`,
      },
      org._id,
      branch._id,
      testUserId,
    );

    expect(paymentResult.invoice.paymentStatus).toBe("paid");

    // Must remain exactly 1 SubscriptionUsage and 1 usedQuantity (no double deduction)
    const usages = await SubscriptionUsage.find({
      appointmentId: apt._id,
      appointmentServiceId: aptServiceId,
    });
    expect(usages).toHaveLength(1);
    expect(usages[0]._id.toString()).toBe(preExistingUsage._id.toString());

    const reloadedSub = await Subscription.findById(sub._id);
    expect(reloadedSub.entitlements[0].usedQuantity).toBe(1);
    expect(reloadedSub.entitlements[0].remainingQuantity).toBe(2);

    const paidLine = paymentResult.invoice.lines.find(
      (l) => l.appointmentServiceId?.toString() === aptServiceId.toString(),
    );
    expect(paidLine.subscriptionUsageId?.toString()).toBe(
      preExistingUsage._id.toString(),
    );
  });

  it("2. Allows re-redemption after a reversed SubscriptionUsage while still blocking two active usages on the same appointmentServiceId", async () => {
    const subA = await Subscription.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      payerCustomerId: customer._id,
      subscriptionCode: `SUB-A-${Date.now()}`,
      planId: plan._id,
      price: 2000,
      status: "cancelled",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 86400000 * 180),
      entitlements: [
        {
          serviceId: service._id,
          serviceName: service.name,
          totalQuantity: 3,
          usedQuantity: 0,
          remainingQuantity: 3,
        },
      ],
    });

    const subB = await Subscription.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      payerCustomerId: customer._id,
      subscriptionCode: `SUB-B-${Date.now()}`,
      planId: plan._id,
      price: 2000,
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 86400000 * 180),
      entitlements: [
        {
          serviceId: service._id,
          serviceName: service.name,
          totalQuantity: 3,
          usedQuantity: 0,
          remainingQuantity: 3,
        },
      ],
    });

    const aptServiceId = new mongoose.Types.ObjectId();
    const apt = await Appointment.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      appointmentCode: `APT-REV-${Date.now()}`,
      startAt: new Date(Date.now() - 7200000),
      endAt: new Date(Date.now() - 3600000),
      appointmentDate: "2026-12-01",
      startTime: "12:00",
      endTime: "13:00",
      bookingType: "walk_in",
      status: "completed",
      services: [
        {
          _id: aptServiceId,
          serviceType: "registered",
          serviceId: service._id,
          name: service.name,
          duration: 30,
          price: 1500,
          appliedSubscriptionId: subB._id,
          isRedeemedViaSubscription: false,
          subscriptionUsageId: null,
        },
      ],
      pricing: { subtotal: 1500, discount: 0, total: 1500 },
      subtotal: 1500,
      totalDuration: 30,
      amountDue: 1500,
    });

    // Reversed usage from cancelled subscription A
    await SubscriptionUsage.create({
      organizationId: org._id,
      branchId: branch._id,
      subscriptionId: subA._id,
      customerId: customer._id,
      serviceId: service._id,
      serviceName: service.name,
      quantity: 1,
      verifiedBy: testUserId,
      verificationMethod: "otp",
      appointmentId: apt._id,
      appointmentServiceId: aptServiceId,
      appointmentCode: apt.appointmentCode,
      isReversed: true,
      reversedAt: new Date(),
    });

    const inv = await billingService.createUnifiedInvoice(
      {
        appointmentId: apt._id,
        branchId: branch._id,
      },
      org._id,
      testUserId,
    );
    await billingService.finalizeInvoice(
      inv._id,
      {},
      org._id,
      branch._id,
      testUserId,
    );

    const activeUsages = await SubscriptionUsage.find({
      appointmentId: apt._id,
      appointmentServiceId: aptServiceId,
      isReversed: false,
    });
    expect(activeUsages).toHaveLength(1);
    expect(activeUsages[0].subscriptionId.toString()).toBe(subB._id.toString());

    // Partial unique index must still reject a second active (isReversed: false) usage
    await expect(
      SubscriptionUsage.create({
        organizationId: org._id,
        branchId: branch._id,
        subscriptionId: subB._id,
        customerId: customer._id,
        serviceId: service._id,
        serviceName: service.name,
        quantity: 1,
        verifiedBy: testUserId,
        verificationMethod: "manual",
        appointmentId: apt._id,
        appointmentServiceId: aptServiceId,
        isReversed: false,
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("3. Standalone redeemSubscription sets appliedSubscriptionId and does not collide when upselling a new subscription on the same invoice", async () => {
    const existingSub = await Subscription.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      payerCustomerId: customer._id,
      subscriptionCode: `SUB-EXIST-${Date.now()}`,
      planId: plan._id,
      price: 2000,
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 86400000 * 180),
      entitlements: [
        {
          serviceId: service._id,
          serviceName: service.name,
          totalQuantity: 3,
          usedQuantity: 0,
          remainingQuantity: 3,
        },
      ],
    });

    const aptServiceId = new mongoose.Types.ObjectId();
    const apt = await Appointment.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      appointmentCode: `APT-RED-${Date.now()}`,
      startAt: new Date(Date.now() - 7200000),
      endAt: new Date(Date.now() - 3600000),
      appointmentDate: "2026-12-09",
      startTime: "10:00",
      endTime: "10:30",
      bookingType: "walk_in",
      status: "completed",
      services: [
        {
          _id: aptServiceId,
          serviceType: "registered",
          serviceId: service._id,
          name: service.name,
          duration: 30,
          price: 1500,
          appliedSubscriptionId: null,
          isRedeemedViaSubscription: false,
          subscriptionUsageId: null,
        },
      ],
      pricing: { subtotal: 1500, discount: 0, total: 1500 },
      subtotal: 1500,
      totalDuration: 30,
      amountDue: 1500,
    });

    await subscriptionService.redeemSubscription(
      existingSub._id,
      branch._id,
      null,
      [{ serviceId: service._id, quantity: 1 }],
      apt._id,
      org._id,
      testUserId,
      { isManual: true, reason: "Desk verification" },
    );

    const updatedApt = await Appointment.findById(apt._id);
    expect(updatedApt.services[0].isRedeemedViaSubscription).toBe(true);
    expect(updatedApt.services[0].appliedSubscriptionId?.toString()).toBe(
      existingSub._id.toString(),
    );
    expect(updatedApt.services[0].subscriptionUsageId).toBeTruthy();

    // Upsell a brand new subscription plan on the same appointment's invoice
    const upsellInvoice = await billingService.createUnifiedInvoice(
      {
        appointmentId: apt._id,
        branchId: branch._id,
        subscriptionLines: [{ planId: plan._id }],
      },
      org._id,
      testUserId,
    );

    await billingService.finalizeInvoice(
      upsellInvoice._id,
      {},
      org._id,
      branch._id,
      testUserId,
    );

    const payRes = await billingService.recordPayment(
      upsellInvoice._id,
      {
        amount: 2000,
        paymentMethod: "card",
        idempotencyKey: `PAY-UPS-${Date.now()}`,
      },
      org._id,
      branch._id,
      testUserId,
    );

    expect(payRes.invoice.paymentStatus).toBe("paid");

    // Newly purchased subscription must NOT have consumed an entitlement for the already-redeemed service
    const subLine = payRes.invoice.lines.find(
      (l) => l.lineType === "subscription",
    );
    const newlyPurchasedSub = await Subscription.findById(subLine.subscriptionId);
    expect(newlyPurchasedSub.entitlements[0].usedQuantity).toBe(0);
    expect(newlyPurchasedSub.entitlements[0].remainingQuantity).toBe(3);

    const usages = await SubscriptionUsage.find({
      appointmentId: apt._id,
      appointmentServiceId: aptServiceId,
    });
    expect(usages).toHaveLength(1);
  });

  it("4. Reverses SubscriptionUsage and restores entitlement when a zero-due finalized invoice is cancelled", async () => {
    const sub = await Subscription.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      payerCustomerId: customer._id,
      subscriptionCode: `SUB-ZERO-${Date.now()}`,
      planId: plan._id,
      price: 2000,
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 86400000 * 180),
      entitlements: [
        {
          serviceId: service._id,
          serviceName: service.name,
          totalQuantity: 1,
          usedQuantity: 0,
          remainingQuantity: 1,
        },
      ],
    });

    const aptServiceId = new mongoose.Types.ObjectId();
    const apt = await Appointment.create({
      organizationId: org._id,
      branchId: branch._id,
      customerId: customer._id,
      appointmentCode: `APT-ZERO-${Date.now()}`,
      startAt: new Date(Date.now() - 7200000),
      endAt: new Date(Date.now() - 3600000),
      appointmentDate: "2026-12-09",
      startTime: "14:00",
      endTime: "14:30",
      bookingType: "walk_in",
      status: "completed",
      services: [
        {
          _id: aptServiceId,
          serviceType: "registered",
          serviceId: service._id,
          name: service.name,
          duration: 30,
          price: 1500,
          appliedSubscriptionId: sub._id,
          isRedeemedViaSubscription: false,
          subscriptionUsageId: null,
        },
      ],
      pricing: { subtotal: 1500, discount: 0, total: 1500 },
      subtotal: 1500,
      totalDuration: 30,
      amountDue: 1500,
    });

    const inv1 = await billingService.createUnifiedInvoice(
      { appointmentId: apt._id, branchId: branch._id },
      org._id,
      testUserId,
    );
    await billingService.finalizeInvoice(
      inv1._id,
      {},
      org._id,
      branch._id,
      testUserId,
    );

    const subAfterFinalize = await Subscription.findById(sub._id);
    expect(subAfterFinalize.entitlements[0].remainingQuantity).toBe(0);
    expect(subAfterFinalize.status).toBe("exhausted");

    // Cancel the zero-due finalized invoice
    await billingService.cancelInvoice(
      inv1._id,
      "Re-billing appointment",
      org._id,
      branch._id,
      testUserId,
    );

    const subAfterCancel = await Subscription.findById(sub._id);
    expect(subAfterCancel.entitlements[0].remainingQuantity).toBe(1);
    expect(subAfterCancel.entitlements[0].usedQuantity).toBe(0);
    expect(subAfterCancel.status).toBe("active");

    // Re-invoicing and finalizing the same appointment succeeds cleanly
    const inv2 = await billingService.createUnifiedInvoice(
      { appointmentId: apt._id, branchId: branch._id },
      org._id,
      testUserId,
    );
    const finalizedInv2 = await billingService.finalizeInvoice(
      inv2._id,
      {},
      org._id,
      branch._id,
      testUserId,
    );
    expect(finalizedInv2.paymentStatus).toBe("paid");

    const activeUsages = await SubscriptionUsage.find({
      appointmentId: apt._id,
      appointmentServiceId: aptServiceId,
      isReversed: false,
    });
    expect(activeUsages).toHaveLength(1);
    expect(activeUsages[0].subscriptionInvoiceId.toString()).toBe(
      inv2._id.toString(),
    );
  });
});
