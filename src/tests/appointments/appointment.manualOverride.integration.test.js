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
import crypto from "node:crypto";
import app from "../../../app.mjs";
import { getIsolatedTestMongoUri } from "../testSetup.js";
import { env } from "../../config/env.js";
import { smsQueue } from "../../queues/client.js";
import { User } from "../../models/users/user.model.js";
import { Role } from "../../models/roles/role.model.js";
import { Permission } from "../../models/permissions/permission.model.js";
import { Organization } from "../../models/organizations/organization.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { Service } from "../../models/services/service.model.js";
import { ServiceCategory } from "../../models/services/serviceCategory.model.js";
import { Staff } from "../../models/staff/staff.model.js";
import { Appointment } from "../../models/appointments/appointment.model.js";
import { Subscription } from "../../models/subscriptions/subscription.model.js";
import { SubscriptionPlan } from "../../models/subscriptions/subscriptionPlan.model.js";
import { SubscriptionUsage } from "../../models/subscriptions/subscriptionUsage.model.js";
import { SubscriptionConsumptionChallenge } from "../../models/subscriptions/subscriptionConsumptionChallenge.model.js";
import { AuditLog, AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";

describe("Appointment Completion Subscription Manual Override & OTP Integration", () => {
  jest.setTimeout(90000);

  let orgId;
  let branchId;
  let customerWithPhone;
  let customerNoPhone;
  let serviceA;
  let staffDoc;
  let subPlan;

  let receptionistWithOverrideToken;
  let receptionistWithoutOverrideToken;
  let managerWithOverrideToken;
  let managerWithoutOverrideToken;
  let receptionistWithOverrideUser;

  let capturedOtp = null;
  let smsQueueSpy;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    const uri = getIsolatedTestMongoUri("appt_sub_test");
    await mongoose.connect(uri);
    await Appointment.syncIndexes();
    await SubscriptionConsumptionChallenge.syncIndexes();
    await SubscriptionUsage.syncIndexes();

    const org = await Organization.create({
      name: "Appointment Override Salon",
      slug: `apt-override-salon-${Date.now()}`,
      status: "active",
    });
    orgId = org._id;

    const branch1 = await Branch.create({
      name: "Main Branch",
      organizationId: orgId,
      code: `MB-${Date.now()}`,
      isActive: true,
    });
    branchId = branch1._id;

    const permNames = [
      "appointments.view",
      "appointments.update_status",
      "subscriptions.redeem",
      "subscriptions.otp_manual_override",
    ];
    const permMap = new Map();
    for (const key of permNames) {
      const p = await Permission.findOneAndUpdate(
        { name: key },
        {
          $setOnInsert: {
            name: key,
            module: "Appointments",
            action: key,
            description: key,
          },
        },
        { upsert: true, returnDocument: "after" },
      );
      permMap.set(key, p._id);
    }

    const createRoleAndUser = async (roleName, permissions, emailPrefix) => {
      const roleDoc = await Role.findOneAndUpdate(
        { organizationId: orgId, name: roleName },
        {
          $set: {
            organizationId: orgId,
            name: roleName,
            permissions: permissions.map((k) => permMap.get(k)),
            isSystemRole: false,
          },
        },
        { upsert: true, returnDocument: "after" },
      );

      const uniqueSuffix = `${emailPrefix}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const user = await User.create({
        organizationId: orgId,
        name: emailPrefix,
        username: `u_${uniqueSuffix}`,
        email: `${uniqueSuffix}@test.com`,
        phone: `+9198701${Math.floor(10000 + Math.random() * 90000)}`,
        password: "Password@123",
        role: roleDoc._id,
        hasOrgWideAccess: true,
        branchAccess: [{ branchId, branchName: "Main Branch", isActive: true }],
        status: "active",
      });

      const token = jwt.sign(
        {
          id: user._id.toString(),
          role: roleDoc.name,
          organizationId: orgId.toString(),
        },
        env.JWT_SECRET,
        { expiresIn: "2h" },
      );

      return { user, token };
    };

    const recWith = await createRoleAndUser(
      "apt_receptionist_override",
      [
        "appointments.view",
        "appointments.update_status",
        "subscriptions.redeem",
        "subscriptions.otp_manual_override",
      ],
      "rec-with-ovr",
    );
    receptionistWithOverrideToken = recWith.token;
    receptionistWithOverrideUser = recWith.user;

    const recWithout = await createRoleAndUser(
      "apt_receptionist_plain",
      [
        "appointments.view",
        "appointments.update_status",
        "subscriptions.redeem",
      ],
      "rec-no-ovr",
    );
    receptionistWithoutOverrideToken = recWithout.token;

    const mgrWith = await createRoleAndUser(
      "apt_manager_override",
      [
        "appointments.view",
        "appointments.update_status",
        "subscriptions.redeem",
        "subscriptions.otp_manual_override",
      ],
      "mgr-with-ovr",
    );
    managerWithOverrideToken = mgrWith.token;

    const mgrWithout = await createRoleAndUser(
      "manager",
      [
        "appointments.view",
        "appointments.update_status",
        "subscriptions.redeem",
      ],
      "mgr-no-ovr",
    );
    managerWithoutOverrideToken = mgrWithout.token;

    customerWithPhone = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "Walkin Customer",
      phone: "+919876501234",
      status: "active",
    });

    customerNoPhone = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "No Phone Customer",
      phone: "+919876509999",
      status: "active",
    });
    await Customer.collection.updateOne(
      { _id: customerNoPhone._id },
      { $unset: { phone: "" } },
    );

    const cat = await ServiceCategory.create({
      organizationId: orgId,
      name: "Hair",
    });

    serviceA = await Service.create({
      organizationId: orgId,
      categoryId: cat._id,
      name: "Signature Cut",
      duration: 45,
      pricing: { basePrice: 600 },
      status: "active",
    });

    staffDoc = await Staff.create({
      organizationId: orgId,
      staffCode: `STF-${Date.now()}`,
      name: "Senior Stylist",
      phone: "+919988776655",
      email: `stylist-${Date.now()}@test.com`,
      designation: "Stylist",
      joiningDate: new Date(),
      status: "active",
    });

    subPlan = await SubscriptionPlan.create({
      organizationId: orgId,
      name: "Hair Care Pack",
      code: `HCP-${Date.now()}`,
      suggestedPrice: 2000,
      validityMonths: 3,
      entitlements: [{ serviceId: serviceA._id, quantity: 5 }],
      permittedBranchIds: [branchId],
      isActive: true,
    });
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    capturedOtp = null;
    await Appointment.deleteMany({});
    await Subscription.deleteMany({});
    await SubscriptionUsage.deleteMany({});
    await SubscriptionConsumptionChallenge.deleteMany({});
    if (smsQueueSpy) {
      smsQueueSpy.mockRestore();
      smsQueueSpy = null;
    }
    smsQueueSpy = jest
      .spyOn(smsQueue, "add")
      .mockImplementation(async (jobName, payload, opts) => {
        if (jobName === "sendOtpSMS") {
          capturedOtp = payload.otp;
        }
        return { id: opts?.jobId || `mock-job-${Date.now()}` };
      });
  });

  async function createSubscription({
    customer,
    status = "active",
    remaining = 3,
  }) {
    const code = `SUB-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    return Subscription.create({
      organizationId: orgId,
      branchId,
      subscriptionCode: code,
      planId: subPlan._id,
      planName: subPlan.name,
      payerCustomerId: customer._id,
      customerId: customer._id,
      price: 2000,
      totalPrice: 2000,
      status,
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 30 * 86400000),
      permittedBranchIds: [branchId],
      entitlements: [
        {
          serviceId: serviceA._id,
          serviceName: serviceA.name,
          totalQuantity: 5,
          usedQuantity: 5 - remaining,
          remainingQuantity: remaining,
        },
      ],
      members: [
        {
          customerId: customer._id,
          status,
          permittedBranchIds: [branchId],
          entitlements: [
            {
              serviceId: serviceA._id,
              serviceName: serviceA.name,
              totalQuantity: 5,
              usedQuantity: 5 - remaining,
              remainingQuantity: remaining,
            },
          ],
        },
      ],
    });
  }

  async function createInProgressAppointment({ customer, subscription }) {
    const code = `APT-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const startAt = new Date();
    const endAt = new Date(startAt.getTime() + 45 * 60000);
    return Appointment.create({
      organizationId: orgId,
      branchId,
      appointmentCode: code,
      customerId: customer._id,
      staffId: staffDoc._id,
      serviceIds: [serviceA._id],
      services: [
        {
          _id: new mongoose.Types.ObjectId(),
          serviceId: serviceA._id,
          name: serviceA.name,
          duration: 45,
          price: 0,
          appliedSubscriptionId: subscription._id,
          isRedeemedViaSubscription: false,
        },
      ],
      totalDuration: 45,
      pricing: {
        subtotal: 0,
        discount: 0,
        tax: 0,
        total: 0,
      },
      bookingType: "walk_in",
      status: "in_progress",
      appointmentDate: startAt,
      startAt,
      endAt,
      startTime: "10:00",
      endTime: "10:45",
      slotMinutes: [600, 615, 630],
    });
  }

  it("allows receptionist with subscriptions.otp_manual_override to override on active subscription and records full audit metadata", async () => {
    const sub = await createSubscription({
      customer: customerWithPhone,
      status: "active",
      remaining: 3,
    });
    const apt = await createInProgressAppointment({
      customer: customerWithPhone,
      subscription: sub,
    });

    const res = await request(app)
      .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
      .set("Authorization", `Bearer ${receptionistWithOverrideToken}`)
      .send({
        branchId: branchId.toString(),
        manualOverride: {
          reasonCode: "sms_delayed",
          reasonText: "Customer waited 3 minutes with no SMS",
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("completed");
    expect(res.body.data.services[0].isRedeemedViaSubscription).toBe(true);

    const updatedSub = await Subscription.findById(sub._id);
    expect(updatedSub.members[0].entitlements[0].remainingQuantity).toBe(2);
    expect(updatedSub.members[0].entitlements[0].usedQuantity).toBe(3);

    const usage = await SubscriptionUsage.findOne({ appointmentId: apt._id });
    expect(usage).toBeTruthy();
    expect(usage.verificationMethod).toBe("manual_override");
    expect(usage.verifiedBy.toString()).toBe(
      receptionistWithOverrideUser._id.toString(),
    );
    expect(usage.overrideMeta.reasonCode).toBe("sms_delayed");
    expect(usage.overrideMeta.reasonText).toBe(
      "Customer waited 3 minutes with no SMS",
    );
    expect(usage.overrideMeta.actorRole).toBe("apt_receptionist_override");
    expect(usage.overrideMeta.permissionUsed).toBe(
      "subscriptions.otp_manual_override",
    );

    const overrideAudit = await AuditLog.findOne({
      entityId: apt._id,
      action: AUDIT_ACTIONS.SUBSCRIPTION_APPOINTMENT_MANUAL_OVERRIDE,
    });
    expect(overrideAudit).toBeTruthy();
    expect(overrideAudit.metadata.verificationMethod).toBe("manual_override");
    expect(overrideAudit.metadata.reasonCode).toBe("sms_delayed");
    expect(overrideAudit.metadata.permissionUsed).toBe(
      "subscriptions.otp_manual_override",
    );
  });

  it("allows manual override for pending_payment subscription and for customers without a phone number", async () => {
    const sub = await createSubscription({
      customer: customerNoPhone,
      status: "pending_payment",
      remaining: 2,
    });
    const apt = await createInProgressAppointment({
      customer: customerNoPhone,
      subscription: sub,
    });

    const res = await request(app)
      .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
      .set("Authorization", `Bearer ${managerWithOverrideToken}`)
      .send({
        branchId: branchId.toString(),
        manualOverride: {
          reasonCode: "customer_no_phone",
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("completed");

    const updatedSub = await Subscription.findById(sub._id);
    expect(updatedSub.members[0].entitlements[0].remainingQuantity).toBe(1);
  });

  it("rejects manager role WITHOUT subscriptions.otp_manual_override with 403 and deducts zero entitlements", async () => {
    const sub = await createSubscription({
      customer: customerWithPhone,
      status: "active",
      remaining: 3,
    });
    const apt = await createInProgressAppointment({
      customer: customerWithPhone,
      subscription: sub,
    });

    const res = await request(app)
      .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
      .set("Authorization", `Bearer ${managerWithoutOverrideToken}`)
      .send({
        branchId: branchId.toString(),
        manualOverride: {
          reasonCode: "sms_delivery_failed",
        },
      });

    expect(res.status).toBe(403);
    const updatedSub = await Subscription.findById(sub._id);
    expect(updatedSub.members[0].entitlements[0].remainingQuantity).toBe(3);
    const updatedApt = await Appointment.findById(apt._id);
    expect(updatedApt.status).toBe("in_progress");
  });

  it("rejects receptionist without permission and ignores arbitrary isManual flags", async () => {
    const sub = await createSubscription({
      customer: customerWithPhone,
      status: "active",
      remaining: 3,
    });
    const apt = await createInProgressAppointment({
      customer: customerWithPhone,
      subscription: sub,
    });

    const resNoPerm = await request(app)
      .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
      .set("Authorization", `Bearer ${receptionistWithoutOverrideToken}`)
      .send({
        branchId: branchId.toString(),
        manualOverride: { reasonCode: "sms_delayed" },
      });
    expect(resNoPerm.status).toBe(403);

    const resFakeFlag = await request(app)
      .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
      .set("Authorization", `Bearer ${receptionistWithoutOverrideToken}`)
      .send({
        branchId: branchId.toString(),
        isManual: true,
      });
    expect(resFakeFlag.status).toBe(400);
  });

  it("validates operational_exception reasonText and cancels any pending OTP challenge upon override", async () => {
    const sub = await createSubscription({
      customer: customerWithPhone,
      status: "active",
      remaining: 2,
    });
    const apt = await createInProgressAppointment({
      customer: customerWithPhone,
      subscription: sub,
    });

    const reqRes = await request(app)
      .post(`/api/v1/appointments/${apt._id}/request-consumption-otp`)
      .set("Authorization", `Bearer ${receptionistWithOverrideToken}`)
      .send({ branchId: branchId.toString() });
    expect(reqRes.status).toBe(200);
    expect(capturedOtp).toMatch(/^\d{6}$/);

    const shortReasonRes = await request(app)
      .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
      .set("Authorization", `Bearer ${receptionistWithOverrideToken}`)
      .send({
        branchId: branchId.toString(),
        manualOverride: {
          reasonCode: "operational_exception",
          reasonText: "abc",
        },
      });
    expect(shortReasonRes.status).toBe(400);

    const validOverrideRes = await request(app)
      .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
      .set("Authorization", `Bearer ${receptionistWithOverrideToken}`)
      .send({
        branchId: branchId.toString(),
        manualOverride: {
          reasonCode: "operational_exception",
          reasonText: "VIP customer phone battery dead at checkout",
        },
      });
    expect(validOverrideRes.status).toBe(200);

    const challenge = await SubscriptionConsumptionChallenge.findOne({
      appointmentId: apt._id,
    });
    expect(challenge.status).toBe("cancelled");
  });

  it("serializes concurrent OTP and manual override attempts so entitlement is deducted strictly once", async () => {
    const sub = await createSubscription({
      customer: customerWithPhone,
      status: "active",
      remaining: 2,
    });
    const apt = await createInProgressAppointment({
      customer: customerWithPhone,
      subscription: sub,
    });

    const reqRes = await request(app)
      .post(`/api/v1/appointments/${apt._id}/request-consumption-otp`)
      .set("Authorization", `Bearer ${receptionistWithOverrideToken}`)
      .send({ branchId: branchId.toString() });
    expect(reqRes.status).toBe(200);

    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
        .set("Authorization", `Bearer ${receptionistWithOverrideToken}`)
        .send({ branchId: branchId.toString(), otp: capturedOtp }),
      request(app)
        .post(`/api/v1/appointments/${apt._id}/complete-with-subscription`)
        .set("Authorization", `Bearer ${receptionistWithOverrideToken}`)
        .send({
          branchId: branchId.toString(),
          manualOverride: { reasonCode: "sms_delayed" },
        }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);

    const updatedSub = await Subscription.findById(sub._id);
    expect(updatedSub.members[0].entitlements[0].remainingQuantity).toBe(1);

    const usages = await SubscriptionUsage.find({
      appointmentId: apt._id,
      isReversed: false,
    });
    expect(usages).toHaveLength(1);
  });
});
