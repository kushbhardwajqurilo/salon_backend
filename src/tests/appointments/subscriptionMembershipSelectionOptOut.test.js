import { describe, expect, it, beforeAll, afterAll, beforeEach, jest } from "@jest/globals";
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
import { Product } from "../../models/inventory/product.model.js";
import { StockBalance } from "../../models/inventory/stockBalance.model.js";
import { Role } from "../../models/roles/role.model.js";
import { Permission } from "../../models/permissions/permission.model.js";
import { User } from "../../models/users/user.model.js";
import { Subscription } from "../../models/subscriptions/subscription.model.js";
import { MembershipPlan } from "../../models/memberships/membershipPlan.model.js";
import { CustomerMembership } from "../../models/memberships/customerMembership.model.js";
import { Appointment } from "../../models/appointments/appointment.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { membershipService } from "../../services/memberships/membership.service.js";

jest.spyOn(redis, "get").mockResolvedValue(null);
jest.spyOn(redis, "setex").mockResolvedValue("OK");

const getFutureDateStr = (daysAhead = 30) => {
  const d = new Date(Date.now() + daysAhead * 86400000);
  return d.toISOString().split("T")[0];
};

describe("Explicit Subscription & Membership Selection / Opt-Out (Appointments & Unified Sale Workspace)", () => {
  jest.setTimeout(45000);

  let org, branch, ownerUser, ownerToken, customer;
  let hairCategory, skinCategory;
  let serviceHaircut, serviceFacial, productSerum;
  let subEarliest, subLater;
  let memHairOnly20, memAllServices10;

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
      Appointment.deleteMany({}),
      Subscription.deleteMany({}),
      CustomerMembership.deleteMany({}),
      MembershipPlan.deleteMany({}),
      StockBalance.deleteMany({}),
      Product.deleteMany({}),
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
      name: "OptOut Test Salon",
      slug: `optout-org-${Date.now()}`,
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
      "subscriptions.redeem",
      "memberships.view",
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
      branchAccess: [{ branchId: branch._id, branchName: "Main Branch", isActive: true }],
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
      name: "Priya Sharma",
      phone: "+919876543210",
      status: "active",
    });

    hairCategory = await ServiceCategory.create({
      organizationId: org._id,
      name: "Hair",
    });
    skinCategory = await ServiceCategory.create({
      organizationId: org._id,
      name: "Skin",
    });

    serviceHaircut = await Service.create({
      organizationId: org._id,
      categoryId: hairCategory._id,
      name: "Classic Haircut",
      duration: 30,
      pricing: { basePrice: 500 },
      status: "active",
    });

    serviceFacial = await Service.create({
      organizationId: org._id,
      categoryId: skinCategory._id,
      name: "Gold Facial",
      duration: 60,
      pricing: { basePrice: 1000 },
      status: "active",
    });

    productSerum = await Product.create({
      organizationId: org._id,
      name: "Hair Serum",
      sku: `SER-${Date.now()}`,
      category: "Haircare",
      stockUnit: "bottle",
      costPrice: 100,
      sellingPrice: 400,
      usageType: "retail_sale",
      status: "active",
    });

    await StockBalance.create({
      organizationId: org._id,
      branchId: branch._id,
      productId: productSerum._id,
      onHand: 20,
      allocated: 0,
      available: 20,
    });

    subEarliest = await Subscription.create({
      organizationId: org._id,
      branchId: branch._id,
      payerCustomerId: customer._id,
      customerId: customer._id,
      subscriptionCode: "SUB-SOON-01",
      price: 1000,
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 5 * 86400000),
      permittedBranchIds: [branch._id],
      members: [
        {
          customerId: customer._id,
          status: "active",
          permittedBranchIds: [branch._id],
          entitlements: [
            {
              serviceId: serviceHaircut._id,
              serviceName: serviceHaircut.name,
              totalQuantity: 3,
              usedQuantity: 0,
              remainingQuantity: 3,
            },
          ],
        },
      ],
      entitlements: [
        {
          serviceId: serviceHaircut._id,
          serviceName: serviceHaircut.name,
          totalQuantity: 3,
          usedQuantity: 0,
          remainingQuantity: 3,
        },
      ],
    });

    subLater = await Subscription.create({
      organizationId: org._id,
      branchId: branch._id,
      payerCustomerId: customer._id,
      customerId: customer._id,
      subscriptionCode: "SUB-LATER-02",
      price: 1500,
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 60 * 86400000),
      permittedBranchIds: [branch._id],
      members: [
        {
          customerId: customer._id,
          status: "active",
          permittedBranchIds: [branch._id],
          entitlements: [
            {
              serviceId: serviceHaircut._id,
              serviceName: serviceHaircut.name,
              totalQuantity: 5,
              usedQuantity: 0,
              remainingQuantity: 5,
            },
          ],
        },
      ],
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

    const planHair20 = await MembershipPlan.create({
      organizationId: org._id,
      name: "Hair VIP 20",
      tier: "Platinum",
      price: 3000,
      validityMonths: 12,
      benefits: {
        serviceDiscountPercentage: 20,
        productDiscountPercentage: 15,
        eligibleServiceCategoryIds: [hairCategory._id],
      },
      isActive: true,
    });

    const planAll10 = await MembershipPlan.create({
      organizationId: org._id,
      name: "All Salon 10",
      tier: "Silver",
      price: 1500,
      validityMonths: 12,
      benefits: {
        serviceDiscountPercentage: 10,
        productDiscountPercentage: 5,
      },
      isActive: true,
    });

    memHairOnly20 = await CustomerMembership.create({
      organizationId: org._id,
      customerId: customer._id,
      payerCustomerId: customer._id,
      membershipPlanId: planHair20._id,
      membershipCode: "MEM-HAIR-20",
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 90 * 86400000),
      planSnapshot: {
        name: planHair20.name,
        tier: planHair20.tier,
        price: planHair20.price,
        validityMonths: 12,
        benefits: planHair20.benefits,
      },
      permittedBranchIds: [branch._id],
    });

    memAllServices10 = await CustomerMembership.create({
      organizationId: org._id,
      customerId: customer._id,
      payerCustomerId: customer._id,
      membershipPlanId: planAll10._id,
      membershipCode: "MEM-ALL-10",
      status: "active",
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 90 * 86400000),
      planSnapshot: {
        name: planAll10.name,
        tier: planAll10.tier,
        price: planAll10.price,
        validityMonths: 12,
        benefits: planAll10.benefits,
      },
      permittedBranchIds: [branch._id],
    });
  });

  it("1. Respects explicit subscription opt-out (null) and explicit later-expiring subscription choice on appointment creation and across membership sync", async () => {
    const resOptOut = await request(app)
      .post("/api/v1/appointments")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString())
      .send({
        branchId: branch._id.toString(),
        customerId: customer._id.toString(),
        services: [
          {
            serviceId: serviceHaircut._id.toString(),
            appliedSubscriptionId: null,
            subscriptionOptOut: true,
          },
          {
            serviceId: serviceFacial._id.toString(),
            appliedSubscriptionId: null,
            subscriptionOptOut: true,
          },
        ],
        appointmentDate: getFutureDateStr(10),
        startTime: "10:00",
        bookingType: "advance",
      });

    expect(resOptOut.status).toBe(201);
    expect(resOptOut.body.data.services[0].appliedSubscriptionId).toBeNull();
    expect(resOptOut.body.data.services[0].subscriptionOptOut).toBe(true);
    // Haircut opted out of sub -> falls back to Hair VIP 20 (20% of 500 = 100);
    // Facial not covered by Hair VIP 20 -> falls back to All Salon 10 (10% of 1000 = 100)
    expect(resOptOut.body.data.services[0].appliedCustomerMembershipId).toBe(
      memHairOnly20._id.toString(),
    );
    expect(resOptOut.body.data.services[0].membershipDiscountAmount).toBe(100);
    expect(resOptOut.body.data.services[1].appliedCustomerMembershipId).toBe(
      memAllServices10._id.toString(),
    );
    expect(resOptOut.body.data.services[1].membershipDiscountAmount).toBe(100);

    // Explicitly pick subLater instead of subEarliest
    const resLaterSub = await request(app)
      .post("/api/v1/appointments")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString())
      .send({
        branchId: branch._id.toString(),
        customerId: customer._id.toString(),
        services: [
          {
            serviceId: serviceHaircut._id.toString(),
            appliedSubscriptionId: subLater._id.toString(),
          },
        ],
        appointmentDate: getFutureDateStr(12),
        startTime: "11:00",
        bookingType: "advance",
      });

    expect(resLaterSub.status).toBe(201);
    expect(resLaterSub.body.data.services[0].appliedSubscriptionId).toBe(
      subLater._id.toString(),
    );

    // Syncing unbilled appointments on membership lifecycle changes MUST NOT overwrite subscription opt-out or explicit subLater choice
    await membershipService.syncUnbilledAppointmentsForCustomer(
      customer._id,
      org._id,
    );

    const optOutAptAfterSync = await Appointment.findById(resOptOut.body.data._id);
    expect(optOutAptAfterSync.services[0].appliedSubscriptionId).toBeNull();
    expect(optOutAptAfterSync.services[0].isRedeemedViaSubscription).toBe(false);
    expect(optOutAptAfterSync.services[0].subscriptionOptOut).toBe(true);

    const laterSubAptAfterSync = await Appointment.findById(
      resLaterSub.body.data._id,
    );
    expect(laterSubAptAfterSync.services[0].appliedSubscriptionId.toString()).toBe(
      subLater._id.toString(),
    );
    expect(laterSubAptAfterSync.services[0].isRedeemedViaSubscription).toBe(false);
  });

  it("2. Respects explicit membership selection and explicit membership opt-out (null) on appointment creation", async () => {
    const res = await request(app)
      .post("/api/v1/appointments")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString())
      .send({
        branchId: branch._id.toString(),
        customerId: customer._id.toString(),
        services: [
          {
            serviceId: serviceHaircut._id.toString(),
            appliedSubscriptionId: null,
            appliedCustomerMembershipId: memAllServices10._id.toString(), // Choose 10% instead of 20%
          },
          {
            serviceId: serviceFacial._id.toString(),
            appliedSubscriptionId: null,
            appliedCustomerMembershipId: null, // Explicit opt-out
          },
        ],
        appointmentDate: getFutureDateStr(14),
        startTime: "12:00",
        bookingType: "advance",
      });

    expect(res.status).toBe(201);
    expect(res.body.data.services[0].appliedCustomerMembershipId).toBe(
      memAllServices10._id.toString(),
    );
    expect(res.body.data.services[0].membershipDiscountAmount).toBe(50);

    expect(res.body.data.services[1].appliedCustomerMembershipId).toBeNull();
    expect(res.body.data.services[1].membershipOptOut).toBe(true);
    expect(res.body.data.services[1].membershipDiscountAmount).toBe(0);

    // Membership sync must preserve explicit choice & opt-out
    await membershipService.syncUnbilledAppointmentsForCustomer(
      customer._id,
      org._id,
    );
    const reloaded = await Appointment.findById(res.body.data._id);
    expect(reloaded.services[0].appliedCustomerMembershipId.toString()).toBe(
      memAllServices10._id.toString(),
    );
    expect(reloaded.services[0].membershipDiscountAmount).toBe(50);
    expect(reloaded.services[1].appliedCustomerMembershipId).toBeNull();
    expect(reloaded.services[1].membershipOptOut).toBe(true);
    expect(reloaded.services[1].membershipDiscountAmount).toBe(0);
  });

  it("3. Unified Sale Workspace checkout respects subscription opt-out, explicit subscription choice, and membership opt-out/choice for walk-in services and products", async () => {
    // 3a. Walk-in service opted out of subscription AND opted out of membership -> full price 500
    const resOptOutAll = await request(app)
      .post("/api/v1/billing/invoices")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString())
      .send({
        branchId: branch._id.toString(),
        customerId: customer._id.toString(),
        serviceLines: [
          {
            serviceId: serviceHaircut._id.toString(),
            quantity: 1,
            appliedSubscriptionId: null,
            appliedCustomerMembershipId: null,
          },
        ],
        productLines: [
          {
            productId: productSerum._id.toString(),
            quantity: 1,
            appliedCustomerMembershipId: null,
          },
        ],
      });

    expect(resOptOutAll.status).toBe(201);
    const inv1 = resOptOutAll.body.data;
    expect(inv1.lines[0].isCoveredBySubscription).toBe(false);
    expect(inv1.lines[0].appliedSubscriptionId).toBeNull();
    expect(inv1.lines[0].isDiscountedByMembership).toBe(false);
    expect(inv1.lines[0].customerPayable).toBe(500);
    expect(inv1.lines[1].isDiscountedByMembership).toBe(false);
    expect(inv1.lines[1].customerPayable).toBe(400);
    expect(inv1.payableAmount).toBe(900);

    // 3b. Walk-in service choosing subLater + Facial choosing memAllServices10 + Product choosing memAllServices10 (5%)
    const resExplicitChoices = await request(app)
      .post("/api/v1/billing/invoices")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Branch-Id", branch._id.toString())
      .send({
        branchId: branch._id.toString(),
        customerId: customer._id.toString(),
        serviceLines: [
          {
            serviceId: serviceHaircut._id.toString(),
            quantity: 1,
            appliedSubscriptionId: subLater._id.toString(),
          },
          {
            serviceId: serviceFacial._id.toString(),
            quantity: 1,
            appliedSubscriptionId: null,
            appliedCustomerMembershipId: memAllServices10._id.toString(),
          },
        ],
        productLines: [
          {
            productId: productSerum._id.toString(),
            quantity: 1,
            appliedCustomerMembershipId: memAllServices10._id.toString(),
          },
        ],
      });

    expect(resExplicitChoices.status).toBe(201);
    const inv2 = resExplicitChoices.body.data;
    // Haircut uses subLater (not subEarliest!)
    expect(inv2.lines[0].isCoveredBySubscription).toBe(true);
    expect(inv2.lines[0].appliedSubscriptionId).toBe(subLater._id.toString());
    // Facial uses memAllServices10 (10% of 1000 = 100)
    expect(inv2.lines[1].appliedCustomerMembershipId).toBe(
      memAllServices10._id.toString(),
    );
    expect(inv2.lines[1].membershipDiscountAmount).toBe(100);
    expect(inv2.lines[1].customerPayable).toBe(900);
    // Product uses memAllServices10 (5% of 400 = 20) instead of memHairOnly20 (15%)
    expect(inv2.lines[2].appliedCustomerMembershipId).toBe(
      memAllServices10._id.toString(),
    );
    expect(inv2.lines[2].membershipDiscountAmount).toBe(20);
    expect(inv2.lines[2].customerPayable).toBe(380);
    expect(inv2.payableAmount).toBe(1280);
  });
});
