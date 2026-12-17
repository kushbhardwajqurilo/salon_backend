import { describe, expect, it, beforeAll, afterAll, beforeEach, jest } from "@jest/globals";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import app from "../../../app.mjs";
import { getIsolatedTestMongoUri } from "../testSetup.js";
import { env } from "../../config/env.js";
import { SmsService } from "../../services/notifications/sms.service.js";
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
import { Appointment } from "../../models/appointments/appointment.model.js";
import { Subscription } from "../../models/subscriptions/subscription.model.js";
import { SubscriptionPlan } from "../../models/subscriptions/subscriptionPlan.model.js";
import { SubscriptionUsage } from "../../models/subscriptions/subscriptionUsage.model.js";
import { SubscriptionConsumptionChallenge } from "../../models/subscriptions/subscriptionConsumptionChallenge.model.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { InvoiceSubscriptionAuthorization } from "../../models/billing/invoiceSubscriptionAuthorization.model.js";
import { Payment } from "../../models/billing/payment.model.js";
import { AuditLog, AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";

describe("Invoice Finalization Subscription OTP, Manual Override & Transaction Integrity", () => {
  jest.setTimeout(90000);

  let orgId;
  let branchId;
  let otherBranchId;
  let customer;
  let serviceA;
  let serviceB;
  let product;
  let subPlanZero;
  let subPlanPaid;

  let receptionistWithOverrideToken;
  let receptionistWithoutOverrideToken;
  let managerWithOverrideToken;
  let managerWithoutOverrideToken;
  let receptionistWithOverrideUser;

  let capturedOtps = [];
  let smsSpy;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    const uri = getIsolatedTestMongoUri("billing_test");
    await mongoose.connect(uri);
    await Invoice.syncIndexes();
    await SubscriptionConsumptionChallenge.syncIndexes();
    await InvoiceSubscriptionAuthorization.syncIndexes();
    await SubscriptionUsage.syncIndexes();

    const org = await Organization.create({
      name: "OTP Auth Salon",
      slug: `otp-auth-salon-${Date.now()}`,
      status: "active",
    });
    orgId = org._id;

    const branch1 = await Branch.create({
      name: "Main Salon",
      organizationId: orgId,
      code: `MS-${Date.now()}`,
      isActive: true,
    });
    branchId = branch1._id;

    const branch2 = await Branch.create({
      name: "Uptown Salon",
      organizationId: orgId,
      code: `US-${Date.now()}`,
      isActive: true,
    });
    otherBranchId = branch2._id;

    const permNames = [
      "billing.checkout",
      "billing.view",
      "billing.void",
      "payments.receive",
      "payments.view",
      "payments.refund",
      "subscriptions.view",
      "subscriptions.sell",
      "subscriptions.redeem",
      "subscriptions.otp_manual_override",
      "appointments.create",
      "appointments.view",
      "appointments.update_status",
    ];
    const permsByName = new Map();
    for (const name of permNames) {
      const doc = await Permission.findOneAndUpdate(
        { name },
        { name, module: "Billing", action: name, description: name },
        { upsert: true, returnDocument: "after" }
      );
      permsByName.set(name, doc._id);
    }

    const baseBillingPerms = [
      "billing.checkout",
      "billing.view",
      "billing.void",
      "payments.receive",
      "payments.view",
      "payments.refund",
      "subscriptions.view",
      "subscriptions.sell",
      "subscriptions.redeem",
      "appointments.view",
      "appointments.update_status",
    ].map((p) => permsByName.get(p));

    const withOverridePerms = [
      ...baseBillingPerms,
      permsByName.get("subscriptions.otp_manual_override"),
    ];

    const createStaffWithRole = async (roleName, permIds) => {
      const suffix = `${roleName}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const roleDoc = await Role.create({
        name: suffix,
        organizationId: orgId,
        permissions: permIds,
      });
      const userDoc = await User.create({
        name: `User ${roleName}`,
        username: `u_${suffix}`,
        email: `${suffix}@test.com`,
        phone: `+9198700${Math.floor(10000 + Math.random() * 90000)}`,
        password: "Password@123",
        role: roleDoc._id,
        organizationId: orgId,
        status: "active",
        hasOrgWideAccess: true,
        branchAccess: [{ branchId, branchName: "Main Salon", isActive: true }],
      });
      const token = jwt.sign(
        { id: userDoc._id.toString(), role: roleDoc.name, organizationId: orgId.toString() },
        env.JWT_SECRET,
        { expiresIn: "2h" }
      );
      return { userDoc, roleDoc, token };
    };

    const recWith = await createStaffWithRole("receptionist_override", withOverridePerms);
    receptionistWithOverrideUser = recWith.userDoc;
    receptionistWithOverrideToken = recWith.token;

    const recWithout = await createStaffWithRole("receptionist", baseBillingPerms);
    receptionistWithoutOverrideToken = recWithout.token;

    // Distinct custom role named manager WITHOUT override permission, plus manager WITH override
    const mgrWithoutRole = await Role.create({
      name: "manager",
      organizationId: orgId,
      permissions: baseBillingPerms,
    });
    const mgrWithoutUser = await User.create({
      name: "Manager Without Override",
      username: `mgr_no_${Date.now()}`,
      email: `mgr_no_${Date.now()}@test.com`,
      phone: "+919870011223",
      password: "Password@123",
      role: mgrWithoutRole._id,
      organizationId: orgId,
      status: "active",
      hasOrgWideAccess: true,
      branchAccess: [{ branchId, branchName: "Main Salon", isActive: true }],
    });
    managerWithoutOverrideToken = jwt.sign(
      { id: mgrWithoutUser._id.toString(), role: mgrWithoutRole.name, organizationId: orgId.toString() },
      env.JWT_SECRET,
      { expiresIn: "2h" }
    );

    const mgrWith = await createStaffWithRole("manager_override", withOverridePerms);
    managerWithOverrideToken = mgrWith.token;

    customer = await Customer.create({
      name: "Verified Guest",
      phone: "+919876543210",
      organizationId: orgId,
      homeBranchId: branchId,
      status: "active",
    });

    const cat = await ServiceCategory.create({ name: "Styling", organizationId: orgId });
    serviceA = await Service.create({
      name: "Signature Haircut",
      categoryId: cat._id,
      duration: 30,
      pricing: { basePrice: 600 },
      organizationId: orgId,
      status: "active",
    });
    serviceB = await Service.create({
      name: "Royal Beard Trim",
      categoryId: cat._id,
      duration: 20,
      pricing: { basePrice: 400 },
      organizationId: orgId,
      status: "active",
    });

    product = await Product.create({
      organizationId: orgId,
      name: "Styling Pomade",
      sku: `POM-${Date.now()}`,
      category: "Hair",
      stockUnit: "bottle",
      costPrice: 150,
      sellingPrice: 500,
      usageType: "retail_sale",
      status: "active",
    });
    await StockBalance.create({
      organizationId: orgId,
      branchId,
      productId: product._id,
      onHand: 100,
      allocated: 0,
      available: 100,
    });

    subPlanPaid = await SubscriptionPlan.create({
      organizationId: orgId,
      name: "Signature 3-Pack",
      code: `SIG3-${Date.now()}`,
      suggestedPrice: 1200,
      validityMonths: 3,
      entitlements: [{ serviceId: serviceA._id, quantity: 3 }],
      permittedBranchIds: [branchId],
      isActive: true,
    });

    const zeroPlanId = new mongoose.Types.ObjectId();
    await SubscriptionPlan.collection.insertOne({
      _id: zeroPlanId,
      organizationId: orgId,
      name: "Complimentary Trial Pack",
      code: `FREE1-${Date.now()}`,
      suggestedPrice: 0,
      validityMonths: 1,
      entitlements: [{ serviceId: serviceA._id, quantity: 1 }],
      permittedBranchIds: [branchId],
      isActive: true,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    subPlanZero = await SubscriptionPlan.findById(zeroPlanId);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  });

  beforeEach(async () => {
    capturedOtps = [];
    jest.restoreAllMocks();
    smsSpy = jest.spyOn(SmsService.prototype, "sendOtpSMS").mockImplementation(async (payload) => {
      capturedOtps.push({ ...payload });
      return { success: true, devMode: true, phone: payload.phone, message: `OTP ${payload.otp}` };
    });

    await Invoice.deleteMany({});
    await InvoiceSubscriptionAuthorization.deleteMany({});
    await SubscriptionConsumptionChallenge.deleteMany({});
    await SubscriptionUsage.deleteMany({});
    await Subscription.deleteMany({});
    await Payment.deleteMany({});
    await Appointment.deleteMany({});
  });

  async function createCustomerSub({
    status = "active",
    remaining = 2,
    service = serviceA,
    permittedBranches = [branchId],
    endDate = new Date(Date.now() + 30 * 86400000),
    targetCustomer = customer,
  } = {}) {
    return Subscription.create({
      organizationId: orgId,
      branchId,
      payerCustomerId: targetCustomer._id,
      customerId: targetCustomer._id,
      subscriptionCode: `SUB-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      planId: subPlanPaid._id,
      price: 1200,
      status,
      startDate: new Date(Date.now() - 86400000),
      endDate,
      permittedBranchIds: permittedBranches,
      members: [
        {
          customerId: targetCustomer._id,
          status,
          permittedBranchIds: permittedBranches,
          entitlements: [
            {
              serviceId: service._id,
              serviceName: service.name,
              totalQuantity: remaining,
              usedQuantity: 0,
              remainingQuantity: remaining,
            },
          ],
        },
      ],
      entitlements: [
        {
          serviceId: service._id,
          serviceName: service.name,
          totalQuantity: remaining,
          usedQuantity: 0,
          remainingQuantity: remaining,
        },
      ],
    });
  }

  async function createCompletedAppt({ subId = null, targetCustomer = customer } = {}) {
    return Appointment.create({
      organizationId: orgId,
      branchId,
      customerId: targetCustomer._id,
      appointmentCode: `APT-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      bookingType: "advance",
      appointmentDate: new Date().toISOString().slice(0, 10),
      startTime: "10:00",
      endTime: "10:30",
      totalDuration: 30,
      startAt: new Date(),
      endAt: new Date(Date.now() + 1800000),
      status: "completed",
      completedAt: new Date(),
      services: [
        {
          _id: new mongoose.Types.ObjectId(),
          serviceId: serviceA._id,
          name: serviceA.name,
          duration: 30,
          price: 600,
          appliedSubscriptionId: subId,
          isRedeemedViaSubscription: false,
        },
      ],
      pricing: { subtotal: 600, total: 600 },
    });
  }

  const postAuth = (path, token = receptionistWithoutOverrideToken) =>
    request(app)
      .post(path)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Branch-Id", branchId.toString());

  it("1. Active subscription requires OTP on finalize (never at draft), succeeds with OTP, and records durable authorization + usage", async () => {
    const sub = await createCustomerSub({ status: "active", remaining: 2 });

    // Draft succeeds without OTP
    const draftRes = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
    });
    expect(draftRes.status).toBe(201);
    const invoiceId = draftRes.body.data._id;

    // Unverified finalize MUST be blocked
    const blockedFin = await postAuth(`/api/v1/billing/invoices/${invoiceId}/finalize`).send({});
    expect(blockedFin.status).toBe(400);
    expect(blockedFin.body.errors?.errorCode).toBe("SUBSCRIPTION_OTP_REQUIRED");

    // Request OTP
    const reqOtp = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`).send({});
    expect(reqOtp.status).toBe(200);
    expect(reqOtp.body.data.dispatchStatus).toBe("sent");
    expect(capturedOtps).toHaveLength(1);
    const rawOtp = capturedOtps[0].otp;

    // Verify & finalize atomically
    const finRes = await postAuth(`/api/v1/billing/invoices/${invoiceId}/finalize`).send({
      challengeId: reqOtp.body.data.challengeId,
      otpCode: rawOtp,
    });
    expect(finRes.status).toBe(200);
    expect(finRes.body.data.status).toBe("finalized");

    const updatedSub = await Subscription.findById(sub._id);
    expect(updatedSub.entitlements[0].usedQuantity).toBe(1);
    expect(updatedSub.entitlements[0].remainingQuantity).toBe(1);

    const usages = await SubscriptionUsage.find({ subscriptionInvoiceId: invoiceId, isReversed: false });
    expect(usages).toHaveLength(1);
    expect(usages[0].verificationMethod).toBe("otp");
    expect(usages[0].challengeId?.toString()).toBe(reqOtp.body.data.challengeId);
    expect(usages[0].invoiceAuthorizationId).toBeTruthy();

    const authDoc = await InvoiceSubscriptionAuthorization.findOne({ invoiceId });
    expect(authDoc.status).toBe("consumed");
    expect(authDoc.verificationMethod).toBe("otp");
  });

  it("2. Preserves business rule: pending_payment subscription IS eligible with OTP verification", async () => {
    const sub = await createCustomerSub({ status: "pending_payment", remaining: 2 });

    const draftRes = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
    });
    expect(draftRes.status).toBe(201);
    const invoiceId = draftRes.body.data._id;

    const otpReq = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`).send({});
    expect(otpReq.status).toBe(200);

    const finRes = await postAuth(`/api/v1/billing/invoices/${invoiceId}/finalize`).send({
      challengeId: otpReq.body.data.challengeId,
      otpCode: capturedOtps[0].otp,
    });
    expect(finRes.status).toBe(200);

    const subAfter = await Subscription.findById(sub._id);
    expect(subAfter.status).toBe("pending_payment");
    expect(subAfter.entitlements[0].usedQuantity).toBe(1);
  });

  it("3. Handles incorrect OTP, max 5 attempts exhaustion, expiry, resend cooldown, and invalidation of previous OTP", async () => {
    const sub = await createCustomerSub({ status: "active", remaining: 2 });
    const draftRes = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
    });
    const invoiceId = draftRes.body.data._id;

    const otpReq1 = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`).send({});
    const challengeId = otpReq1.body.data.challengeId;
    const firstOtp = capturedOtps[0].otp;

    // Resend inside 60s cooldown blocked with 429
    const earlyResend = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`).send({});
    expect(earlyResend.status).toBe(429);
    expect(earlyResend.body.errors?.errorCode).toBe("OTP_RESEND_COOLDOWN");

    // Simulate cooldown elapsed -> resend -> previous OTP MUST be invalidated!
    await SubscriptionConsumptionChallenge.updateOne(
      { _id: challengeId },
      { $set: { resendAvailableAt: new Date(Date.now() - 1000) } }
    );
    const otpReq2 = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`).send({});
    expect(otpReq2.status).toBe(200);
    expect(capturedOtps).toHaveLength(2);
    const secondOtp = capturedOtps[1].otp;

    if (firstOtp !== secondOtp) {
      const oldOtpTry = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/verify`).send({
        challengeId,
        otpCode: firstOtp,
      });
      expect(oldOtpTry.status).toBe(400);
      expect(oldOtpTry.body.errors?.errorCode).toBe("INVALID_OTP");
    }

    // Wrong OTP up to 5 total attempts exhausts challenge (persists outside rolled-back tx)
    const chalNow = await SubscriptionConsumptionChallenge.findById(challengeId);
    let wrongNum = secondOtp === "000000" ? "111111" : "000000";
    for (let i = chalNow.attempts; i < 4; i++) {
      const bad = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/verify`).send({
        challengeId,
        otpCode: wrongNum,
      });
      expect(bad.status).toBe(400);
      expect(bad.body.errors?.errorCode).toBe("INVALID_OTP");
    }
    const fifthBad = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/verify`).send({
      challengeId,
      otpCode: wrongNum,
    });
    expect(fifthBad.status).toBe(429);
    expect(fifthBad.body.errors?.errorCode).toBe("OTP_MAX_ATTEMPTS_REACHED");

    // Even entering valid secondOtp is now rejected while exhausted
    const blockedValid = await postAuth(`/api/v1/billing/invoices/${invoiceId}/finalize`).send({
      challengeId,
      otpCode: secondOtp,
    });
    expect(blockedValid.status).toBe(429);

    // Simulate expiry -> allows requesting a brand new OTP
    await SubscriptionConsumptionChallenge.updateOne(
      { _id: challengeId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const freshOtpReq = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`).send({});
    expect(freshOtpReq.status).toBe(200);
    const newChalId = freshOtpReq.body.data.challengeId;

    // Expired OTP rejection check
    await SubscriptionConsumptionChallenge.updateOne(
      { _id: newChalId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const expiredRes = await postAuth(`/api/v1/billing/invoices/${invoiceId}/finalize`).send({
      challengeId: newChalId,
      otpCode: capturedOtps[2].otp,
    });
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.errors?.errorCode).toBe("OTP_EXPIRED");
    expect((await Subscription.findById(sub._id)).entitlements[0].usedQuantity).toBe(0);
  });

  it("4. SMS provider failure marks dispatchStatus=failed, lifts cooldown, and never silently authorizes", async () => {
    const sub = await createCustomerSub({ status: "active", remaining: 2 });
    const draftRes = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
    });
    const invoiceId = draftRes.body.data._id;

    smsSpy.mockRejectedValueOnce(new Error("Gateway 503 Timeout"));
    const failRes = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`).send({});
    expect(failRes.status).toBe(502);
    expect(failRes.body.errors?.errorCode).toBe("SMS_DELIVERY_FAILED");

    const chal = await SubscriptionConsumptionChallenge.findById(failRes.body.errors.challengeId);
    expect(chal.dispatchStatus).toBe("failed");
    expect(chal.deliveryError).toContain("Gateway 503 Timeout");

    // Immediate retry succeeds because failure lifted resend cooldown
    const retryRes = await postAuth(`/api/v1/billing/invoices/${invoiceId}/subscription-otp/request`).send({});
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.dispatchStatus).toBe("sent");
    expect((await Subscription.findById(sub._id)).entitlements[0].usedQuantity).toBe(0);
  });

  it("5. Permission-based manual override: authorized receptionist & manager succeed; unauthorized staff OR manager WITHOUT permission get 403", async () => {
    const sub = await createCustomerSub({ status: "active", remaining: 4 });

    const makeDraft = async () => {
      const r = await postAuth("/api/v1/billing/invoices").send({
        branchId: branchId.toString(),
        customerId: customer._id.toString(),
        serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
      });
      return r.body.data._id;
    };

    const inv1 = await makeDraft();

    // Receptionist WITHOUT permission -> 403 (both on endpoint and inline on finalize)
    const recDenied1 = await postAuth(
      `/api/v1/billing/invoices/${inv1}/subscription-otp/manual-override`,
      receptionistWithoutOverrideToken
    ).send({ reasonCode: "sms_delivery_failed" });
    expect(recDenied1.status).toBe(403);

    const recDeniedInline = await postAuth(
      `/api/v1/billing/invoices/${inv1}/finalize`,
      receptionistWithoutOverrideToken
    ).send({ manualOverride: { reasonCode: "sms_delivery_failed" } });
    expect(recDeniedInline.status).toBe(403);

    // Manager WITHOUT permission -> 403 (role title alone must NOT grant override)
    const mgrDenied1 = await postAuth(
      `/api/v1/billing/invoices/${inv1}/subscription-otp/manual-override`,
      managerWithoutOverrideToken
    ).send({ reasonCode: "sms_delivery_failed" });
    expect(mgrDenied1.status).toBe(403);

    const mgrDeniedInline = await postAuth(
      `/api/v1/billing/invoices/${inv1}/finalize`,
      managerWithoutOverrideToken
    ).send({ manualOverride: { reasonCode: "sms_delivery_failed" } });
    expect(mgrDeniedInline.status).toBe(403);

    // Client-supplied bogus isManual: true flag is ignored/rejected
    const bogusManual = await postAuth(
      `/api/v1/billing/invoices/${inv1}/finalize`,
      receptionistWithoutOverrideToken
    ).send({ isManual: true });
    expect(bogusManual.status).toBe(400);

    // Missing reason rejected even with permission
    const missingReason = await postAuth(
      `/api/v1/billing/invoices/${inv1}/subscription-otp/manual-override`,
      receptionistWithOverrideToken
    ).send({});
    expect(missingReason.status).toBe(400);

    // Receptionist WITH permission -> succeeds + records audit log + usage verificationMethod="manual_override"
    const recOk = await postAuth(
      `/api/v1/billing/invoices/${inv1}/finalize`,
      receptionistWithOverrideToken
    ).send({
      manualOverride: {
        reasonCode: "customer_no_phone",
        reasonText: "Guest lost phone before appointment",
      },
    });
    expect(recOk.status).toBe(200);

    const usage1 = await SubscriptionUsage.findOne({ subscriptionInvoiceId: inv1 });
    expect(usage1.verificationMethod).toBe("manual_override");
    expect(usage1.verifiedBy.toString()).toBe(receptionistWithOverrideUser._id.toString());
    expect(usage1.overrideMeta?.reasonCode).toBe("customer_no_phone");
    expect(usage1.overrideMeta?.permissionUsed).toBe("subscriptions.otp_manual_override");

    const audit = await AuditLog.findOne({
      entityId: new mongoose.Types.ObjectId(inv1),
      action: AUDIT_ACTIONS.SUBSCRIPTION_INVOICE_MANUAL_OVERRIDE,
    });
    expect(audit).toBeTruthy();
    expect(audit.metadata.verificationMethod).toBe("manual_override");
    expect(audit.metadata.reasonCode).toBe("customer_no_phone");
    expect(audit.metadata.coveredServices).toHaveLength(1);

    // Manager WITH permission also succeeds & duplicate override is rejected
    const inv2 = await makeDraft();
    const mgrAuth = await postAuth(
      `/api/v1/billing/invoices/${inv2}/subscription-otp/manual-override`,
      managerWithOverrideToken
    ).send({ reasonCode: "sms_delivery_failed" });
    expect(mgrAuth.status).toBe(200);

    const dupOverride = await postAuth(
      `/api/v1/billing/invoices/${inv2}/subscription-otp/manual-override`,
      managerWithOverrideToken
    ).send({ reasonCode: "sms_delivery_failed" });
    expect(dupOverride.status).toBe(409);

    const inv2Fin = await postAuth(`/api/v1/billing/invoices/${inv2}/finalize`, managerWithOverrideToken).send({
      authorizationId: mgrAuth.body.data.authorizationId,
    });
    expect(inv2Fin.status).toBe(200);
  });

  it("6. Preserves pre-completed appointment OTP usage (no second OTP), invalidates auth on draft modification, and handles retry after finalize failure", async () => {
    const sub = await createCustomerSub({ status: "active", remaining: 3 });
    const apt = await createCompletedAppt({ subId: sub._id });

    // Simulate pre-existing OTP usage from appointment completion
    const preUsage = await SubscriptionUsage.create({
      organizationId: orgId,
      branchId,
      subscriptionId: sub._id,
      customerId: customer._id,
      serviceId: serviceA._id,
      serviceName: serviceA.name,
      quantity: 1,
      verifiedBy: receptionistWithOverrideUser._id,
      verificationMethod: "otp",
      appointmentId: apt._id,
      appointmentServiceId: apt.services[0]._id,
      reason: `Appointment ${apt.appointmentCode} completed via subscription`,
    });
    apt.services[0].isRedeemedViaSubscription = true;
    apt.services[0].subscriptionUsageId = preUsage._id;
    await apt.save();
    await Subscription.updateOne(
      { _id: sub._id },
      { $inc: { "entitlements.0.usedQuantity": 1, "entitlements.0.remainingQuantity": -1, "members.0.entitlements.0.usedQuantity": 1, "members.0.entitlements.0.remainingQuantity": -1 } }
    );

    // 6a. Invoice containing ONLY that already-verified appointment finalizes cleanly WITHOUT second OTP
    const draft1 = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      appointmentId: apt._id.toString(),
    });
    expect(draft1.status).toBe(201);
    const fin1 = await postAuth(`/api/v1/billing/invoices/${draft1.body.data._id}/finalize`).send({});
    expect(fin1.status).toBe(200);
    expect(await SubscriptionUsage.countDocuments({ subscriptionId: sub._id, isReversed: false })).toBe(1);

    // 6b. Invoice edit after verification invalidates durable authorization
    const draft2 = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
    });
    const inv2Id = draft2.body.data._id;

    const req1 = await postAuth(`/api/v1/billing/invoices/${inv2Id}/subscription-otp/request`).send({});
    const ver1 = await postAuth(`/api/v1/billing/invoices/${inv2Id}/subscription-otp/verify`).send({
      challengeId: req1.body.data.challengeId,
      otpCode: capturedOtps[0].otp,
    });
    expect(ver1.status).toBe(200);
    const staleAuthId = ver1.body.data.authorizationId;

    // Modify invoice coverage via draft discount/update? Change line coverage via service/subscription edit on Invoice
    await Invoice.updateOne(
      { _id: inv2Id },
      { $inc: { coverageRevision: 1 } }
    );
    const staleFin = await postAuth(`/api/v1/billing/invoices/${inv2Id}/finalize`).send({
      authorizationId: staleAuthId,
    });
    expect(staleFin.status).toBe(409);
    expect(staleFin.body.errors?.errorCode).toBe("COVERAGE_CHANGED");

    // Re-verify for new revision -> simulate transient failure on finalize -> retry succeeds with durable auth!
    const req2 = await postAuth(`/api/v1/billing/invoices/${inv2Id}/subscription-otp/request`).send({});
    const ver2 = await postAuth(`/api/v1/billing/invoices/${inv2Id}/subscription-otp/verify`).send({
      challengeId: req2.body.data.challengeId,
      otpCode: capturedOtps[1].otp,
    });
    expect(ver2.status).toBe(200);

    const auditSaveSpy = jest.spyOn(AuditLog.prototype, "save").mockImplementationOnce(async () => {
      throw new Error("Simulated DB audit outage before finalize commit");
    });
    const failFin = await postAuth(`/api/v1/billing/invoices/${inv2Id}/finalize`).send({
      authorizationId: ver2.body.data.authorizationId,
    });
    expect(failFin.status).toBe(500);
    auditSaveSpy.mockRestore();

    // Invoice rolled back to draft cleanly, and retrying finalize with durable auth succeeds without new OTP!
    expect((await Invoice.findById(inv2Id)).status).toBe("draft");
    const retryFin = await postAuth(`/api/v1/billing/invoices/${inv2Id}/finalize`).send({
      authorizationId: ver2.body.data.authorizationId,
    });
    expect(retryFin.status).toBe(200);
    expect((await Invoice.findById(inv2Id)).status).toBe("finalized");
  });

  it("7. Same-cart subscription purchase: zero-due immediate activation AND positive-due partial/full payment + voidPayment reversal", async () => {
    // 7a. Zero-due same-cart plan upsell (₹0 complimentary plan covering completed serviceA)
    const apt1 = await createCompletedAppt({ subId: null });
    const draftZero = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      appointmentId: apt1._id.toString(),
      subscriptionLines: [{ planId: subPlanZero._id.toString() }],
    });
    expect(draftZero.status).toBe(201);
    expect(draftZero.body.data.payableAmount).toBe(0);
    const invZeroId = draftZero.body.data._id;

    // Must require OTP!
    const blockedZero = await postAuth(`/api/v1/billing/invoices/${invZeroId}/finalize`).send({});
    expect(blockedZero.status).toBe(400);

    const reqZero = await postAuth(`/api/v1/billing/invoices/${invZeroId}/subscription-otp/request`).send({});
    const finZero = await postAuth(`/api/v1/billing/invoices/${invZeroId}/finalize`).send({
      challengeId: reqZero.body.data.challengeId,
      otpCode: capturedOtps[0].otp,
    });
    expect(finZero.status).toBe(200);
    expect(finZero.body.data.paymentStatus).toBe("paid");

    // Zero-due invoice immediately instantiated Subscription + Usage(method="otp")
    const zeroCreatedSub = await Subscription.findOne({ invoiceId: invZeroId });
    expect(zeroCreatedSub).toBeTruthy();
    expect(zeroCreatedSub.status).toBe("exhausted");
    expect(zeroCreatedSub.entitlements[0].usedQuantity).toBe(1);
    const zeroUsage = await SubscriptionUsage.findOne({ subscriptionInvoiceId: invZeroId });
    expect(zeroUsage.verificationMethod).toBe("otp");

    // 7b. Positive-due same-cart upsell (Signature 3-Pack ₹1200 + completed serviceA waived + product ₹500 = ₹1700)
    const apt2 = await createCompletedAppt({ subId: null });
    const draftPaid = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      appointmentId: apt2._id.toString(),
      subscriptionLines: [{ planId: subPlanPaid._id.toString() }],
      productLines: [{ productId: product._id.toString(), quantity: 1 }],
    });
    expect(draftPaid.status).toBe(201);
    const invPaidId = draftPaid.body.data._id;
    const totalDue = draftPaid.body.data.payableAmount;
    expect(totalDue).toBe(1700);

    const reqPaid = await postAuth(`/api/v1/billing/invoices/${invPaidId}/subscription-otp/request`).send({});
    const finPaid = await postAuth(`/api/v1/billing/invoices/${invPaidId}/finalize`).send({
      challengeId: reqPaid.body.data.challengeId,
      otpCode: capturedOtps[1].otp,
    });
    expect(finPaid.status).toBe(200);
    expect(await Subscription.findOne({ invoiceId: invPaidId })).toBeNull(); // waits for full payment

    // Partial payment ₹500: authorization stays active, no duplicate subscription yet
    const pay1 = await postAuth(`/api/v1/billing/invoices/${invPaidId}/payments`)
      .set("Idempotency-Key", "partial-1")
      .send({ amount: 500, paymentMethod: "cash" });
    expect(pay1.status).toBe(201);
    expect(pay1.body.data.invoice.paymentStatus).toBe("partially_paid");
    expect(await Subscription.findOne({ invoiceId: invPaidId })).toBeNull();

    // Full remaining payment ₹1200 + idempotent retry with same Idempotency-Key
    const pay2 = await postAuth(`/api/v1/billing/invoices/${invPaidId}/payments`)
      .set("Idempotency-Key", "final-2")
      .send({ amount: 1200, paymentMethod: "upi" });
    expect(pay2.status).toBe(201);
    expect(pay2.body.data.invoice.paymentStatus).toBe("paid");

    const pay2Retry = await postAuth(`/api/v1/billing/invoices/${invPaidId}/payments`)
      .set("Idempotency-Key", "final-2")
      .send({ amount: 1200, paymentMethod: "upi" });
    expect(pay2Retry.status).toBe(200);
    expect(pay2Retry.body.data.isIdempotentReplay).toBe(true);

    const paidSubs = await Subscription.find({ invoiceId: invPaidId });
    expect(paidSubs).toHaveLength(1);
    expect(paidSubs[0].status).toBe("active");
    expect(paidSubs[0].entitlements[0].usedQuantity).toBe(1);
    expect(paidSubs[0].entitlements[0].remainingQuantity).toBe(2);

    const paidUsages = await SubscriptionUsage.find({ subscriptionInvoiceId: invPaidId, isReversed: false });
    expect(paidUsages).toHaveLength(1);
    expect(paidUsages[0].verificationMethod).toBe("otp");

    // Void payment ₹1200 -> reverses upsell usage & cancels the unpaid upsell sub!
    const voidPay = await postAuth(`/api/v1/billing/payments/${pay2.body.data.payment._id}/void`).send({
      reason: "Customer changed card",
    });
    expect(voidPay.status).toBe(200);
    const activeUsagesAfterVoid = await SubscriptionUsage.find({
      subscriptionInvoiceId: invPaidId,
      isReversed: false,
    });
    expect(activeUsagesAfterVoid).toHaveLength(0);
    const upsellSubAfterVoid = await Subscription.findById(paidSubs[0]._id);
    expect(upsellSubAfterVoid.status).toBe("cancelled");
  });

  it("8. Transaction Atomicity & Concurrency: rolls back on mid-tx failures, blocks simultaneous double-deduction & concurrent override+OTP", async () => {
    const sub = await createCustomerSub({ status: "active", remaining: 1 });

    // 8a. Failure after entitlement deduction but before usage save commits
    const d1 = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
    });
    const inv1Id = d1.body.data._id;
    const req1 = await postAuth(`/api/v1/billing/invoices/${inv1Id}/subscription-otp/request`).send({});

    const usageSaveSpy = jest.spyOn(SubscriptionUsage.prototype, "save").mockImplementationOnce(async () => {
      throw new Error("Simulated write failure during SubscriptionUsage save");
    });

    const failMidTx = await postAuth(`/api/v1/billing/invoices/${inv1Id}/finalize`).send({
      challengeId: req1.body.data.challengeId,
      otpCode: capturedOtps[0].otp,
    });
    expect(failMidTx.status).toBe(500);
    usageSaveSpy.mockRestore();

    // Assert complete rollback: invoice still draft, sub remainingQuantity still 1, challenge still pending, zero auth docs
    expect((await Invoice.findById(inv1Id)).status).toBe("draft");
    expect((await Subscription.findById(sub._id)).entitlements[0].remainingQuantity).toBe(1);
    expect((await SubscriptionConsumptionChallenge.findById(req1.body.data.challengeId)).status).toBe("pending");
    expect(await InvoiceSubscriptionAuthorization.countDocuments({ invoiceId: inv1Id })).toBe(0);

    // Retry after rollback succeeds cleanly!
    const okRetry = await postAuth(`/api/v1/billing/invoices/${inv1Id}/finalize`).send({
      challengeId: req1.body.data.challengeId,
      otpCode: capturedOtps[0].otp,
    });
    expect(okRetry.status).toBe(200);
    expect((await Subscription.findById(sub._id)).entitlements[0].remainingQuantity).toBe(0);

    // Cancel invoice1 to restore remaining=1 for concurrency test
    const cancel1 = await postAuth(`/api/v1/billing/invoices/${inv1Id}/cancel`).send({ reason: "Reset quota" });
    expect(cancel1.status).toBe(200);
    expect((await Subscription.findById(sub._id)).entitlements[0].remainingQuantity).toBe(1);

    // 8b. Two simultaneous finalizations competing for the LAST remaining entitlement (remaining = 1)
    const dRaceA = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
    });
    const dRaceB = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub._id.toString() }],
    });
    const invA = dRaceA.body.data._id;
    const invB = dRaceB.body.data._id;

    const otpA = await postAuth(`/api/v1/billing/invoices/${invA}/subscription-otp/request`).send({});
    const otpB = await postAuth(`/api/v1/billing/invoices/${invB}/subscription-otp/request`).send({});
    const codeA = capturedOtps[1].otp;
    const codeB = capturedOtps[2].otp;

    const [resRaceA, resRaceB] = await Promise.all([
      postAuth(`/api/v1/billing/invoices/${invA}/finalize`).send({
        challengeId: otpA.body.data.challengeId,
        otpCode: codeA,
      }),
      postAuth(`/api/v1/billing/invoices/${invB}/finalize`).send({
        challengeId: otpB.body.data.challengeId,
        otpCode: codeB,
      }),
    ]);

    const statuses = [resRaceA.status, resRaceB.status].sort();
    expect(statuses[0]).toBe(200);
    expect([409, 500]).toContain(statuses[1]); // loser gets 409 entitlement/write conflict

    const subPostRace = await Subscription.findById(sub._id);
    expect(subPostRace.entitlements[0].usedQuantity).toBe(1);
    expect(subPostRace.entitlements[0].remainingQuantity).toBe(0);
    expect(await SubscriptionUsage.countDocuments({ subscriptionId: sub._id, isReversed: false })).toBe(1);

    // 8c. Concurrent OTP verify + Manual Override on the same draft invoice -> only one succeeds!
    const sub2 = await createCustomerSub({ status: "active", remaining: 2 });
    const dConcurrent = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: sub2._id.toString() }],
    });
    const invC = dConcurrent.body.data._id;
    const reqC = await postAuth(`/api/v1/billing/invoices/${invC}/subscription-otp/request`).send({});
    const codeC = capturedOtps[3].otp;

    const [otpWinOrLose, overrideWinOrLose] = await Promise.all([
      postAuth(`/api/v1/billing/invoices/${invC}/subscription-otp/verify`, receptionistWithOverrideToken).send({
        challengeId: reqC.body.data.challengeId,
        otpCode: codeC,
      }),
      postAuth(`/api/v1/billing/invoices/${invC}/subscription-otp/manual-override`, receptionistWithOverrideToken).send({
        reasonCode: "sms_delayed",
      }),
    ]);
    expect([otpWinOrLose.status, overrideWinOrLose.status].sort()).toEqual([200, 409]);
    expect(await InvoiceSubscriptionAuthorization.countDocuments({ invoiceId: invC, status: { $in: ["active", "consumed"] } })).toBe(1);
  });

  it("9. Enforces expiry date and branch eligibility inside finalization", async () => {
    // Create draft while valid, then expire subscription before finalization
    const expSub = await createCustomerSub({
      status: "active",
      remaining: 2,
      endDate: new Date(Date.now() + 3600000),
    });
    const dExp = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: expSub._id.toString() }],
    });
    expect(dExp.status).toBe(201);
    await Subscription.updateOne({ _id: expSub._id }, { $set: { endDate: new Date(Date.now() - 3600000) } });

    const finExp = await postAuth(
      `/api/v1/billing/invoices/${dExp.body.data._id}/finalize`,
      receptionistWithOverrideToken
    ).send({ manualOverride: { reasonCode: "operational_exception", reasonText: "Test override check" } });
    expect(finExp.status).toBe(400);

    // Create draft while branch-permitted, then restrict branch before finalization
    const branchSub = await createCustomerSub({
      status: "active",
      remaining: 2,
      permittedBranches: [branchId],
    });
    const dBranch = await postAuth("/api/v1/billing/invoices").send({
      branchId: branchId.toString(),
      customerId: customer._id.toString(),
      serviceLines: [{ serviceId: serviceA._id.toString(), quantity: 1, appliedSubscriptionId: branchSub._id.toString() }],
    });
    expect(dBranch.status).toBe(201);
    await Subscription.updateOne(
      { _id: branchSub._id },
      { $set: { permittedBranchIds: [otherBranchId], "members.0.permittedBranchIds": [otherBranchId] } }
    );

    const finBranch = await postAuth(
      `/api/v1/billing/invoices/${dBranch.body.data._id}/finalize`,
      receptionistWithOverrideToken
    ).send({ manualOverride: { reasonCode: "operational_exception", reasonText: "Test branch check" } });
    expect(finBranch.status).toBe(403);
  });
});
