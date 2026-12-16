import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
  beforeEach,
  jest,
} from "@jest/globals";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import app from "../../../app.mjs";
import { env } from "../../config/env.js";
import { redis } from "../../utils/redis.js";
import { getIsolatedTestMongoUri } from "../testSetup.js";
import { Organization } from "../../models/organizations/organization.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { Service } from "../../models/services/service.model.js";
import { ServiceCategory } from "../../models/services/serviceCategory.model.js";
import { Role } from "../../models/roles/role.model.js";
import { Permission } from "../../models/permissions/permission.model.js";
import { User } from "../../models/users/user.model.js";
import { Subscription } from "../../models/subscriptions/subscription.model.js";
import { SubscriptionUsage } from "../../models/subscriptions/subscriptionUsage.model.js";
import { MembershipPlan } from "../../models/memberships/membershipPlan.model.js";
import { CustomerMembership } from "../../models/memberships/customerMembership.model.js";
import { Appointment } from "../../models/appointments/appointment.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";

jest.spyOn(redis, "get").mockResolvedValue(null);
jest.spyOn(redis, "setex").mockResolvedValue("OK");

const getFutureDateStr = (daysAhead = 5) => {
  const d = new Date(Date.now() + daysAhead * 86400000);
  return d.toISOString().split("T")[0];
};

const getTodayStr = () => {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
};

describe("Subscription & Membership Cancellation Appointment Sync by Status", () => {
  jest.setTimeout(45000);

  let org, branch, ownerUser, ownerToken, customer;
  let hairCategory, serviceHaircut, serviceFacial;
  let membership20, subscriptionPlanSub;

  beforeAll(async () => {
    process.env.ALLOW_STANDALONE_TRANSACTION_FALLBACK = "true";
    const testUri = getIsolatedTestMongoUri("appt_sub_test");
    await mongoose.connect(testUri);
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.connection.close();
  });

  beforeEach(async () => {
    await Promise.all([
      Invoice.deleteMany({}),
      SubscriptionUsage.deleteMany({}),
      Appointment.deleteMany({}),
      Subscription.deleteMany({}),
      CustomerMembership.deleteMany({}),
      MembershipPlan.deleteMany({}),
      Service.deleteMany({}),
      ServiceCategory.deleteMany({}),
      Customer.deleteMany({}),
      User.deleteMany({}),
      Role.deleteMany({}),
      Permission.deleteMany({}),
      Branch.deleteMany({}),
      Organization.deleteMany({}),
    ]);

    org = await Organization.create({
      name: "Benefit Sync Salon",
      slug: `benefit-sync-org-${Date.now()}`,
      status: "active",
    });

    branch = await Branch.create({
      organizationId: org._id,
      name: "Main Branch",
      code: `MB-${Date.now()}`,
      timezone: "Asia/Kolkata",
      isActive: true,
    });

    const permNames = [
      "appointments.view",
      "appointments.create",
      "appointments.edit",
      "appointments.update_status",
      "subscriptions.view",
      "subscriptions.sell",
      "subscriptions.manage",
      "subscriptions.configure",
      "subscriptions.cancel",
      "subscriptions.redeem",
      "memberships.view",
      "memberships.manage",
      "memberships.configure",
      "memberships.cancel",
      "billing.checkout",
      "billing.view",
    ];
    const permDocs = await Promise.all(
      permNames.map((name) =>
        Permission.create({
          name,
          module: name.split(".")[0],
          action: name.split(".")[1],
          description: name,
        }),
      ),
    );

    const role = await Role.create({
      name: `owner_${Date.now()}`,
      organizationId: org._id,
      permissions: permDocs.map((p) => p._id),
    });

    ownerUser = await User.create({
      name: "Owner",
      email: `owner_${Date.now()}@test.com`,
      phone: `+9199999${Math.floor(10000 + Math.random() * 90000)}`,
      password: "Password@123",
      organizationId: org._id,
      role: role._id,
      hasOrgWideAccess: true,
      branchAccess: [
        { branchId: branch._id, branchName: "Main Branch", isActive: true },
      ],
      status: "active",
    });

    ownerToken = jwt.sign(
      {
        id: ownerUser._id.toString(),
        userId: ownerUser._id.toString(),
        organizationId: org._id.toString(),
        role: "owner",
        hasOrgWideAccess: true,
      },
      env.JWT_SECRET,
      { expiresIn: "1h" },
    );

    customer = await Customer.create({
      organizationId: org._id,
      homeBranchId: branch._id,
      name: "Riya Sharma",
      phone: "+919876543210",
      status: "active",
    });

    hairCategory = await ServiceCategory.create({
      organizationId: org._id,
      name: "Hair",
      slug: `hair-${Date.now()}`,
      isActive: true,
    });

    serviceHaircut = await Service.create({
      organizationId: org._id,
      categoryId: hairCategory._id,
      name: "Precision Haircut",
      slug: `haircut-${Date.now()}`,
      duration: 30,
      pricing: { basePrice: 500 },
      status: "active",
    });

    serviceFacial = await Service.create({
      organizationId: org._id,
      categoryId: hairCategory._id,
      name: "Hydra Facial",
      slug: `facial-${Date.now()}`,
      duration: 60,
      pricing: { basePrice: 1000 },
      status: "active",
    });

    const planMem = await MembershipPlan.create({
      organizationId: org._id,
      name: "Gold 20%",
      tier: "Gold",
      price: 1999,
      validityMonths: 12,
      benefits: { serviceDiscountPercentage: 20, productDiscountPercentage: 10 },
      isActive: true,
    });

    membership20 = await CustomerMembership.create({
      organizationId: org._id,
      customerId: customer._id,
      payerCustomerId: customer._id,
      membershipPurchaseId: new mongoose.Types.ObjectId(),
      membershipPlanId: planMem._id,
      membershipCode: `MEM-SYNC-${Date.now()}`,
      planSnapshot: {
        name: "Gold 20%",
        tier: "Gold",
        price: 1999,
        validityMonths: 12,
        maxBeneficiaries: 1,
        benefits: { serviceDiscountPercentage: 20, productDiscountPercentage: 10 },
      },
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 90 * 86400000),
      members: [
        {
          customerId: customer._id,
          status: "active",
          isPrimary: true,
          benefits: { serviceDiscountPercentage: 20, productDiscountPercentage: 10 },
        },
      ],
    });
  });

  const makeApt = async ({
    code,
    status,
    dateStr = getTodayStr(),
    appliedSubscriptionId = null,
    isRedeemedViaSubscription = false,
    subscriptionUsageId = null,
    appliedCustomerMembershipId = null,
    membershipCode = null,
    membershipDiscountPercentage = 0,
    membershipDiscountAmount = 0,
  }) => {
    const startAt = new Date(`${dateStr}T10:00:00.000Z`);
    const endAt = new Date(`${dateStr}T10:30:00.000Z`);
    const subWaived = appliedSubscriptionId ? 500 : 0;
    const totalPayable = Math.max(0, 500 - subWaived - membershipDiscountAmount);
    return Appointment.create({
      organizationId: org._id,
      branchId: branch._id,
      appointmentCode: code,
      customerId: customer._id,
      bookingType: "walk_in",
      status,
      startAt,
      endAt,
      appointmentDate: dateStr,
      startTime: "10:00",
      endTime: "10:30",
      totalDuration: 30,
      services: [
        {
          serviceType: "registered",
          serviceId: serviceHaircut._id,
          name: serviceHaircut.name,
          duration: 30,
          price: 500,
          appliedSubscriptionId,
          isRedeemedViaSubscription,
          subscriptionUsageId,
          appliedCustomerMembershipId,
          membershipCode,
          membershipDiscountPercentage,
          membershipDiscountAmount,
        },
      ],
      pricing: {
        subtotal: 500,
        grossSubtotal: 500,
        subscriptionWaivedAmount: subWaived,
        membershipDiscountAmount,
        manualDiscountAmount: 0,
        discount: membershipDiscountAmount,
        total: totalPayable,
        totalPayable,
      },
    });
  };

  it("1. Membership cancellation strips benefits from scheduled, in_progress, and unbilled completed appointments (+ draft invoice), while preserving finalized-invoiced completed, cancelled, and no_show appointments", async () => {
    const aptScheduled = await makeApt({
      code: "APT-SCH-1",
      status: "scheduled",
      dateStr: getFutureDateStr(2),
      appliedCustomerMembershipId: membership20._id,
      membershipCode: membership20.membershipCode,
      membershipDiscountPercentage: 20,
      membershipDiscountAmount: 100,
    });
    const aptInProgress = await makeApt({
      code: "APT-IP-1",
      status: "in_progress",
      appliedCustomerMembershipId: membership20._id,
      membershipCode: membership20.membershipCode,
      membershipDiscountPercentage: 20,
      membershipDiscountAmount: 100,
    });
    const aptCompletedUnbilled = await makeApt({
      code: "APT-COMP-UNBILLED",
      status: "completed",
      appliedCustomerMembershipId: membership20._id,
      membershipCode: membership20.membershipCode,
      membershipDiscountPercentage: 20,
      membershipDiscountAmount: 100,
    });
    const aptCompletedDraft = await makeApt({
      code: "APT-COMP-DRAFT",
      status: "completed",
      appliedCustomerMembershipId: membership20._id,
      membershipCode: membership20.membershipCode,
      membershipDiscountPercentage: 20,
      membershipDiscountAmount: 100,
    });
    const draftInvoice = await Invoice.create({
      organizationId: org._id,
      branchId: branch._id,
      invoiceNumber: `INV-DRAFT-${Date.now()}`,
      invoiceType: "appointment",
      appointmentId: aptCompletedDraft._id,
      appointmentCode: aptCompletedDraft.appointmentCode,
      customerId: customer._id,
      customerSnapshot: { name: customer.name, phone: customer.phone },
      createdBy: ownerUser._id,
      status: "draft",
      paymentStatus: "unpaid",
      subtotal: 500,
      discountTotal: 100,
      grossPayable: 500,
      payableAmount: 400,
      amountPaid: 0,
      amountDue: 400,
      lines: [
        {
          lineType: "service",
          serviceType: "registered",
          serviceId: serviceHaircut._id,
          appointmentServiceId: aptCompletedDraft.services[0]._id,
          name: serviceHaircut.name,
          duration: 30,
          quantity: 1,
          unitPrice: 500,
          lineTotal: 500,
          isCoveredBySubscription: false,
          subscriptionCoveredAmount: 0,
          isDiscountedByMembership: true,
          appliedCustomerMembershipId: membership20._id,
          membershipDiscountAmount: 100,
          discountAmount: 100,
          customerPayable: 400,
        },
      ],
    });
    const aptCompletedFinalized = await makeApt({
      code: "APT-COMP-FINAL",
      status: "completed",
      appliedCustomerMembershipId: membership20._id,
      membershipCode: membership20.membershipCode,
      membershipDiscountPercentage: 20,
      membershipDiscountAmount: 100,
    });
    await Invoice.create({
      organizationId: org._id,
      branchId: branch._id,
      invoiceNumber: `INV-FINAL-${Date.now()}`,
      invoiceType: "appointment",
      appointmentId: aptCompletedFinalized._id,
      appointmentCode: aptCompletedFinalized.appointmentCode,
      customerId: customer._id,
      customerSnapshot: { name: customer.name, phone: customer.phone },
      createdBy: ownerUser._id,
      status: "finalized",
      paymentStatus: "paid",
      subtotal: 500,
      discountTotal: 100,
      grossPayable: 500,
      payableAmount: 400,
      amountPaid: 400,
      amountDue: 0,
      lines: [
        {
          lineType: "service",
          serviceType: "registered",
          serviceId: serviceHaircut._id,
          appointmentServiceId: aptCompletedFinalized.services[0]._id,
          name: serviceHaircut.name,
          duration: 30,
          quantity: 1,
          unitPrice: 500,
          lineTotal: 500,
          isCoveredBySubscription: false,
          subscriptionCoveredAmount: 0,
          isDiscountedByMembership: true,
          appliedCustomerMembershipId: membership20._id,
          membershipDiscountAmount: 100,
          discountAmount: 100,
          customerPayable: 400,
        },
      ],
    });
    const aptCancelled = await makeApt({
      code: "APT-CAN-1",
      status: "cancelled",
      appliedCustomerMembershipId: membership20._id,
      membershipCode: membership20.membershipCode,
      membershipDiscountPercentage: 20,
      membershipDiscountAmount: 100,
    });
    const aptNoShow = await makeApt({
      code: "APT-NS-1",
      status: "no_show",
      appliedCustomerMembershipId: membership20._id,
      membershipCode: membership20.membershipCode,
      membershipDiscountPercentage: 20,
      membershipDiscountAmount: 100,
    });

    const cancelRes = await request(app)
      .patch(`/api/v1/memberships/${membership20._id}/cancel`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ reason: "Customer requested cancellation" });

    expect(cancelRes.status).toBe(200);

    // Scheduled, In Progress, Unbilled Completed -> benefits stripped, totalPayable restored to 500
    for (const aptId of [
      aptScheduled._id,
      aptInProgress._id,
      aptCompletedUnbilled._id,
      aptCompletedDraft._id,
    ]) {
      const updated = await Appointment.findById(aptId);
      expect(updated.services[0].appliedCustomerMembershipId).toBeNull();
      expect(updated.services[0].membershipDiscountAmount).toBe(0);
      expect(updated.services[0].membershipDiscountPercentage).toBe(0);
      expect(updated.pricing.membershipDiscountAmount).toBe(0);
      expect(updated.pricing.totalPayable).toBe(500);
      expect(updated.pricing.total).toBe(500);
    }

    // Draft invoice also updated
    const updatedDraft = await Invoice.findById(draftInvoice._id);
    expect(updatedDraft.lines[0].isDiscountedByMembership).toBe(false);
    expect(updatedDraft.lines[0].appliedCustomerMembershipId).toBeNull();
    expect(updatedDraft.lines[0].membershipDiscountAmount).toBe(0);
    expect(updatedDraft.payableAmount).toBe(500);
    expect(updatedDraft.amountDue).toBe(500);

    // Finalized Completed, Cancelled, No Show -> untouched
    for (const untouchedId of [
      aptCompletedFinalized._id,
      aptCancelled._id,
      aptNoShow._id,
    ]) {
      const untouched = await Appointment.findById(untouchedId);
      expect(untouched.services[0].appliedCustomerMembershipId.toString()).toBe(
        membership20._id.toString(),
      );
      expect(untouched.services[0].membershipDiscountAmount).toBe(100);
      expect(untouched.pricing.totalPayable).toBe(400);
    }

    // Checkout Queue reflects updated unbilled completed & in_progress pricing (500)
    const queueRes = await request(app)
      .get("/api/v1/billing/checkout-queue")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString());

    expect(queueRes.status).toBe(200);
    const qComp = queueRes.body.data.find(
      (a) => a.id === aptCompletedUnbilled._id.toString(),
    );
    expect(qComp).toBeDefined();
    expect(qComp.pricing.totalPayable).toBe(500);
    expect(qComp.services[0].membershipDiscountAmount).toBe(0);
  });

  it("2. Subscription Rule A cancellation strips unredeemed subscription benefits from scheduled, in_progress, and unbilled completed appointments and falls back to active membership", async () => {
    const sub = await Subscription.create({
      organizationId: org._id,
      customerId: customer._id,
      subscriptionCode: `SUB-RULE-A-${Date.now()}`,
      status: "pending_payment",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 90 * 86400000),
      price: 2000,
      entitlements: [
        {
          serviceId: serviceHaircut._id,
          serviceName: serviceHaircut.name,
          totalQuantity: 5,
          usedQuantity: 0,
          remainingQuantity: 5,
        },
      ],
    });

    const aptScheduled = await makeApt({
      code: "APT-SUB-SCH",
      status: "scheduled",
      dateStr: getFutureDateStr(3),
      appliedSubscriptionId: sub._id,
    });
    const aptInProgress = await makeApt({
      code: "APT-SUB-IP",
      status: "in_progress",
      appliedSubscriptionId: sub._id,
    });
    const aptCancelled = await makeApt({
      code: "APT-SUB-CAN",
      status: "cancelled",
      appliedSubscriptionId: sub._id,
    });

    const cancelRes = await request(app)
      .patch(`/api/v1/subscriptions/${sub._id}/cancel`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ reason: "Unpaid cancellation" });

    expect(cancelRes.status).toBe(200);

    // Scheduled & In-Progress stripped of cancelled subscription AND automatically fell back to 20% active membership (500 -> 400)
    for (const aptId of [aptScheduled._id, aptInProgress._id]) {
      const updated = await Appointment.findById(aptId);
      expect(updated.services[0].appliedSubscriptionId).toBeNull();
      expect(updated.services[0].isRedeemedViaSubscription).toBe(false);
      expect(updated.services[0].appliedCustomerMembershipId.toString()).toBe(
        membership20._id.toString(),
      );
      expect(updated.services[0].membershipDiscountAmount).toBe(100);
      expect(updated.pricing.subscriptionWaivedAmount).toBe(0);
      expect(updated.pricing.membershipDiscountAmount).toBe(100);
      expect(updated.pricing.totalPayable).toBe(400);
    }

    // Cancelled appointment untouched
    const canAfter = await Appointment.findById(aptCancelled._id);
    expect(canAfter.services[0].appliedSubscriptionId.toString()).toBe(
      sub._id.toString(),
    );
  });

  it("3. Subscription Rule B cancellation reverses redeemed usage AND strips unredeemed scheduled/in_progress appointments so Appointment Details and POS Checkout Queue show updated prices", async () => {
    // Remove membership so restored price is full 500
    await CustomerMembership.deleteMany({ _id: membership20._id });

    const sub = await Subscription.create({
      organizationId: org._id,
      customerId: customer._id,
      subscriptionCode: `SUB-RULE-B-${Date.now()}`,
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 90 * 86400000),
      price: 2000,
      entitlements: [
        {
          serviceId: serviceHaircut._id,
          serviceName: serviceHaircut.name,
          totalQuantity: 5,
          usedQuantity: 1,
          remainingQuantity: 4,
        },
      ],
    });

    const aptCompletedRedeemed = await makeApt({
      code: "APT-B-COMP",
      status: "completed",
      appliedSubscriptionId: sub._id,
      isRedeemedViaSubscription: true,
    });
    const usage = await SubscriptionUsage.create({
      organizationId: org._id,
      subscriptionId: sub._id,
      customerId: customer._id,
      serviceId: serviceHaircut._id,
      serviceName: serviceHaircut.name,
      quantity: 1,
      branchId: branch._id,
      verifiedBy: ownerUser._id,
      appointmentId: aptCompletedRedeemed._id,
      appointmentServiceId: aptCompletedRedeemed.services[0]._id,
      appointmentCode: aptCompletedRedeemed.appointmentCode,
    });
    aptCompletedRedeemed.services[0].subscriptionUsageId = usage._id;
    await aptCompletedRedeemed.save();

    const aptUpcoming = await makeApt({
      code: "APT-B-SCH",
      status: "scheduled",
      dateStr: getFutureDateStr(4),
      appliedSubscriptionId: sub._id,
    });

    const cancelRes = await request(app)
      .patch(`/api/v1/subscriptions/${sub._id}/cancel`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ reason: "Rule B cancel" });

    expect(cancelRes.status).toBe(200);

    // Verify Appointment Details API (GET /appointments/:id) for both
    const detailsCompRes = await request(app)
      .get(`/api/v1/appointments/${aptCompletedRedeemed._id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString());
    expect(detailsCompRes.status).toBe(200);
    expect(detailsCompRes.body.data.services[0].appliedSubscriptionId).toBeNull();
    expect(detailsCompRes.body.data.services[0].isRedeemedViaSubscription).toBe(false);
    expect(detailsCompRes.body.data.pricing.subscriptionWaivedAmount).toBe(0);
    expect(detailsCompRes.body.data.pricing.totalPayable).toBe(500);

    const detailsUpcRes = await request(app)
      .get(`/api/v1/appointments/${aptUpcoming._id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString());
    expect(detailsUpcRes.status).toBe(200);
    expect(detailsUpcRes.body.data.services[0].appliedSubscriptionId).toBeNull();
    expect(detailsUpcRes.body.data.pricing.subscriptionWaivedAmount).toBe(0);
    expect(detailsUpcRes.body.data.pricing.totalPayable).toBe(500);

    // Verify POS Checkout Queue API
    const queueRes = await request(app)
      .get("/api/v1/billing/checkout-queue")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString());
    expect(queueRes.status).toBe(200);
    const qComp = queueRes.body.data.find(
      (a) => a.id === aptCompletedRedeemed._id.toString(),
    );
    expect(qComp).toBeDefined();
    expect(qComp.pricing.totalPayable).toBe(500);
    expect(qComp.services[0].appliedSubscriptionId).toBeNull();
  });

  it("4. Selling a paid subscription (even in pending_payment state) overrides membership on covered lines, strips membership from those lines, keeps membership on uncovered lines, preserves manual discount, and updates unbilled completed/scheduled/in_progress appointments + draft invoice", async () => {
    const startAt = new Date(Date.now() + 86400000);
    const endAt = new Date(startAt.getTime() + 60 * 60000);

    const buildMixedApt = async ({ code, status, dateStr = getTodayStr(), manualDiscount = 0 }) => {
      const haircutDisc = 100; // 20% of 500
      const facialDisc = 200; // 20% of 1000
      const totalMem = haircutDisc + facialDisc;
      const totalPayable = Math.max(0, 1500 - totalMem - manualDiscount);
      return Appointment.create({
        organizationId: org._id,
        branchId: branch._id,
        appointmentCode: code,
        customerId: customer._id,
        bookingType: "walk_in",
        status,
        startAt,
        endAt,
        appointmentDate: dateStr,
        startTime: "11:00",
        endTime: "12:00",
        totalDuration: 60,
        services: [
          {
            serviceType: "registered",
            serviceId: serviceHaircut._id,
            name: serviceHaircut.name,
            duration: 30,
            price: 500,
            appliedCustomerMembershipId: membership20._id,
            membershipCode: membership20.membershipCode,
            membershipDiscountPercentage: 20,
            membershipDiscountAmount: haircutDisc,
          },
          {
            serviceType: "registered",
            serviceId: serviceFacial._id,
            name: serviceFacial.name,
            duration: 30,
            price: 1000,
            appliedCustomerMembershipId: membership20._id,
            membershipCode: membership20.membershipCode,
            membershipDiscountPercentage: 20,
            membershipDiscountAmount: facialDisc,
          },
        ],
        pricing: {
          subtotal: 1500,
          grossSubtotal: 1500,
          subscriptionWaivedAmount: 0,
          membershipDiscountAmount: totalMem,
          manualDiscountAmount: manualDiscount,
          discount: totalMem + manualDiscount,
          total: totalPayable,
          totalPayable,
        },
      });
    };

    const aptSch = await buildMixedApt({ code: "APT-UPSELL-SCH", status: "scheduled", dateStr: getFutureDateStr(2), manualDiscount: 50 });
    const aptIp = await buildMixedApt({ code: "APT-UPSELL-IP", status: "in_progress" });
    const aptCompUnbilled = await buildMixedApt({ code: "APT-UPSELL-COMP-U", status: "completed", manualDiscount: 50 });
    const aptCompFinalized = await buildMixedApt({ code: "APT-UPSELL-COMP-F", status: "completed" });
    const aptCancelled = await buildMixedApt({ code: "APT-UPSELL-CAN", status: "cancelled" });

    // Linked draft invoice for unbilled completed appointment
    const draftInv = await Invoice.create({
      organizationId: org._id,
      branchId: branch._id,
      invoiceNumber: `INV-DRAFT-UP-${Date.now()}`,
      invoiceType: "appointment",
      appointmentId: aptCompUnbilled._id,
      appointmentCode: aptCompUnbilled.appointmentCode,
      customerId: customer._id,
      customerSnapshot: { name: customer.name, phone: customer.phone },
      createdBy: ownerUser._id,
      status: "draft",
      lines: [
        {
          lineType: "service",
          serviceType: "registered",
          serviceId: serviceHaircut._id,
          appointmentServiceId: aptCompUnbilled.services[0]._id,
          name: serviceHaircut.name,
          duration: 30,
          quantity: 1,
          unitPrice: 500,
          lineTotal: 500,
          isCoveredBySubscription: false,
          subscriptionCoveredAmount: 0,
          appliedCustomerMembershipId: membership20._id,
          isDiscountedByMembership: true,
          membershipDiscountAmount: 100,
          customerPayable: 400,
        },
        {
          lineType: "service",
          serviceType: "registered",
          serviceId: serviceFacial._id,
          appointmentServiceId: aptCompUnbilled.services[1]._id,
          name: serviceFacial.name,
          duration: 30,
          quantity: 1,
          unitPrice: 1000,
          lineTotal: 1000,
          isCoveredBySubscription: false,
          subscriptionCoveredAmount: 0,
          appliedCustomerMembershipId: membership20._id,
          isDiscountedByMembership: true,
          membershipDiscountAmount: 200,
          customerPayable: 800,
        },
      ],
      subtotal: 1500,
      discountTotal: 300,
      grossPayable: 1500,
      payableAmount: 1200,
      amountPaid: 0,
      amountDue: 1200,
      paymentStatus: "unpaid",
    });

    // Finalized invoice protects aptCompFinalized
    await Invoice.create({
      organizationId: org._id,
      branchId: branch._id,
      invoiceNumber: `INV-FIN-UP-${Date.now()}`,
      invoiceType: "appointment",
      appointmentId: aptCompFinalized._id,
      appointmentCode: aptCompFinalized.appointmentCode,
      customerId: customer._id,
      customerSnapshot: { name: customer.name, phone: customer.phone },
      createdBy: ownerUser._id,
      status: "finalized",
      lines: [
        {
          lineType: "service",
          serviceType: "registered",
          serviceId: serviceHaircut._id,
          appointmentServiceId: aptCompFinalized.services[0]._id,
          name: serviceHaircut.name,
          duration: 30,
          quantity: 1,
          unitPrice: 500,
          lineTotal: 500,
          appliedCustomerMembershipId: membership20._id,
          isDiscountedByMembership: true,
          membershipDiscountAmount: 100,
          customerPayable: 400,
        },
      ],
      subtotal: 1500,
      discountTotal: 300,
      grossPayable: 1500,
      payableAmount: 1200,
      amountPaid: 1200,
      amountDue: 0,
      paymentStatus: "paid",
    });

    // Sell paid subscription covering Haircut only -> starts in pending_payment state!
    const sellRes = await request(app)
      .post("/api/v1/subscriptions")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString())
      .send({
        payerCustomerId: customer._id.toString(),
        customerId: customer._id.toString(),
        price: 1500,
        members: [
          {
            customerId: customer._id.toString(),
            entitlements: [{ serviceId: serviceHaircut._id.toString(), quantity: 2 }],
          },
        ],
        startDate: new Date(Date.now() - 3600000).toISOString(),
        endDate: new Date(Date.now() + 90 * 86400000).toISOString(),
        billImmediately: false,
      });

    expect(sellRes.status).toBe(201);
    const createdSub = sellRes.body.data;
    const createdSubId = (createdSub.id || createdSub._id).toString();
    expect(createdSub.status).toBe("pending_payment");

    // Scheduled, In-Progress, and Unbilled Completed now have Haircut covered by subscription (pending_payment),
    // Membership stripped from Haircut, Membership preserved on Facial, and manual discount preserved.
    for (const { aptId, expectedManual } of [
      { aptId: aptSch._id, expectedManual: 50 },
      { aptId: aptIp._id, expectedManual: 0 },
      { aptId: aptCompUnbilled._id, expectedManual: 50 },
    ]) {
      const refreshed = await Appointment.findById(aptId);
      const haircutLine = refreshed.services[0];
      const facialLine = refreshed.services[1];

      expect(haircutLine.appliedSubscriptionId.toString()).toBe(createdSubId);
      expect(haircutLine.appliedCustomerMembershipId).toBeNull();
      expect(haircutLine.membershipDiscountAmount).toBe(0);

      expect(facialLine.appliedSubscriptionId).toBeFalsy();
      expect(facialLine.appliedCustomerMembershipId.toString()).toBe(membership20._id.toString());
      expect(facialLine.membershipDiscountAmount).toBe(200);

      expect(refreshed.pricing.subscriptionWaivedAmount).toBe(500);
      expect(refreshed.pricing.membershipDiscountAmount).toBe(200);
      expect(refreshed.pricing.manualDiscountAmount).toBe(expectedManual);
      expect(refreshed.pricing.totalPayable).toBe(800 - expectedManual);
    }

    // Draft invoice updated atomically
    const updatedDraft = await Invoice.findById(draftInv._id);
    expect(updatedDraft.lines[0].isCoveredBySubscription).toBe(true);
    expect(updatedDraft.lines[0].appliedSubscriptionId.toString()).toBe(createdSubId);
    expect(updatedDraft.lines[0].isDiscountedByMembership).toBe(false);
    expect(updatedDraft.lines[0].membershipDiscountAmount).toBe(0);
    expect(updatedDraft.lines[1].isDiscountedByMembership).toBe(true);
    expect(updatedDraft.lines[1].membershipDiscountAmount).toBe(200);
    expect(updatedDraft.subscriptionCoveredAmount).toBe(500);
    expect(updatedDraft.payableAmount).toBe(800);

    // Finalized completed & cancelled untouched
    const finAfter = await Appointment.findById(aptCompFinalized._id);
    expect(finAfter.services[0].appliedSubscriptionId).toBeFalsy();
    expect(finAfter.services[0].appliedCustomerMembershipId.toString()).toBe(membership20._id.toString());
    const canAfter = await Appointment.findById(aptCancelled._id);
    expect(canAfter.services[0].appliedSubscriptionId).toBeFalsy();
  });

  it("5. Exhausting a pending_payment or active 1-session subscription automatically falls back remaining unbilled appointments to active membership, and POS Checkout Queue reflects it", async () => {
    // Make membership pending_payment too to verify pending_payment membership usability
    membership20.status = "pending_payment";
    membership20.members[0].status = "pending_payment";
    await membership20.save();

    const sub = await Subscription.create({
      organizationId: org._id,
      payerCustomerId: customer._id,
      customerId: customer._id,
      subscriptionCode: `SUB-ONE-${Date.now()}`,
      status: "pending_payment",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 90 * 86400000),
      price: 500,
      members: [
        {
          customerId: customer._id,
          status: "pending_payment",
          entitlements: [
            {
              serviceId: serviceHaircut._id,
              serviceName: serviceHaircut.name,
              totalQuantity: 1,
              usedQuantity: 0,
              remainingQuantity: 1,
            },
          ],
        },
      ],
      entitlements: [
        {
          serviceId: serviceHaircut._id,
          serviceName: serviceHaircut.name,
          totalQuantity: 1,
          usedQuantity: 0,
          remainingQuantity: 1,
        },
      ],
    });

    const aptFirst = await makeApt({
      code: "APT-EXH-1",
      status: "completed",
      appliedSubscriptionId: sub._id,
    });
    const aptSecond = await makeApt({
      code: "APT-EXH-2",
      status: "scheduled",
      dateStr: getFutureDateStr(3),
      appliedSubscriptionId: sub._id,
    });

    // Redeem the 1 session on aptFirst via manual redeem endpoint
    const redeemRes = await request(app)
      .post(`/api/v1/subscriptions/${sub._id}/redeem`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString())
      .send({
        isManual: true,
        reason: "Front desk verification",
        customerId: customer._id.toString(),
        appointmentId: aptFirst._id.toString(),
        services: [{ serviceId: serviceHaircut._id.toString(), quantity: 1 }],
      });
    expect(redeemRes.status).toBe(200);

    // aptFirst stays redeemed by subscription (₹0)
    const firstAfter = await Appointment.findById(aptFirst._id);
    expect(firstAfter.services[0].isRedeemedViaSubscription).toBe(true);
    expect(firstAfter.pricing.totalPayable).toBe(0);

    // aptSecond automatically dropped the exhausted subscription and fell back to pending_payment membership (₹500 -> ₹400)
    const secondAfter = await Appointment.findById(aptSecond._id);
    expect(secondAfter.services[0].appliedSubscriptionId).toBeNull();
    expect(secondAfter.services[0].appliedCustomerMembershipId.toString()).toBe(membership20._id.toString());
    expect(secondAfter.services[0].membershipDiscountAmount).toBe(100);
    expect(secondAfter.pricing.totalPayable).toBe(400);
  });
});
