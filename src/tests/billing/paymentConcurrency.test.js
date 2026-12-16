import { describe, expect, it, beforeAll, afterAll, jest } from "@jest/globals";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import app from "../../../app.mjs";
import { env } from "../../../src/config/env.js";
import { redis } from "../../../src/utils/redis.js";
import "../../database/db.js";
import { getIsolatedTestMongoUri } from "../testSetup.js";

import { Organization } from "../../../src/models/organizations/organization.model.js";
import { Branch } from "../../../src/models/branches/branch.model.js";
import { Customer } from "../../../src/models/customers/customer.model.js";
import { Role } from "../../../src/models/roles/role.model.js";
import { Permission } from "../../../src/models/permissions/permission.model.js";
import { User } from "../../../src/models/users/user.model.js";
import { Invoice } from "../../../src/models/billing/invoice.model.js";
import { Payment } from "../../../src/models/billing/payment.model.js";

jest.spyOn(redis, "get").mockResolvedValue(null);
jest.spyOn(redis, "setex").mockResolvedValue("OK");

describe("Concurrent Payment Idempotency Integration", () => {
  jest.setTimeout(45000);

  let orgAId, orgBId;
  let branchAId, branchBId;
  let tokenA, tokenB;
  let invoiceA1, invoiceA2;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    const testUri = getIsolatedTestMongoUri("billing_test");
    await mongoose.connect(testUri);
    await Promise.all([
      User.deleteMany({}),
      Role.deleteMany({}),
      Permission.deleteMany({}),
      Organization.deleteMany({}),
      Branch.deleteMany({}),
      Customer.deleteMany({}),
      Invoice.deleteMany({}),
      Payment.deleteMany({}),
    ]);

    const orgA = await Organization.create({
      name: "Org A Concurrency",
      ownerEmail: "ownera-pc@example.com",
      status: "active",
    });
    const orgB = await Organization.create({
      name: "Org B Concurrency",
      ownerEmail: "ownerb-pc@example.com",
      status: "active",
    });
    orgAId = orgA._id;
    orgBId = orgB._id;

    const branchA = await Branch.create({
      organizationId: orgAId,
      name: "Branch A",
      code: "PCA",
      isActive: true,
    });
    const branchB = await Branch.create({
      organizationId: orgBId,
      name: "Branch B",
      code: "PCB",
      isActive: true,
    });
    branchAId = branchA._id;
    branchBId = branchB._id;

    const permView = await Permission.create({
      key: "billing.view",
      name: "billing.view",
      description: "View billing",
      action: "view",
      module: "billing",
      isActive: true,
    });
    const permCheckout = await Permission.create({
      key: "billing.checkout",
      name: "billing.checkout",
      description: "Checkout",
      action: "checkout",
      module: "billing",
      isActive: true,
    });

    const permPaymentsReceive = await Permission.create({
      key: "payments.receive",
      name: "payments.receive",
      description: "Receive payments",
      action: "receive",
      module: "payments",
      isActive: true,
    });

    const roleA = await Role.create({
      organizationId: orgAId,
      name: "owner",
      displayName: "Owner",
      permissions: [permView._id, permCheckout._id, permPaymentsReceive._id],
      isSystem: true,
      isActive: true,
    });
    const roleB = await Role.create({
      organizationId: orgBId,
      name: "owner_b",
      displayName: "Owner B",
      permissions: [permView._id, permCheckout._id, permPaymentsReceive._id],
      isSystem: true,
      isActive: true,
    });

    const userA = await User.create({
      organizationId: orgAId,
      name: "User A",
      email: "usera-pc@example.com",
      phone: "9999800001",
      password: "Password123!",
      role: roleA._id,
      hasOrgWideAccess: true,
      branchAccess: [],
      isActive: true,
    });
    const userB = await User.create({
      organizationId: orgBId,
      name: "User B",
      email: "userb-pc@example.com",
      phone: "9999800002",
      password: "Password123!",
      role: roleB._id,
      hasOrgWideAccess: true,
      branchAccess: [],
      isActive: true,
    });

    const jwtSecret = env.JWT_SECRET || env.JWT_ACCESS_SECRET;
    tokenA = jwt.sign({ id: userA._id.toString() }, jwtSecret, { expiresIn: "1h" });
    tokenB = jwt.sign({ id: userB._id.toString() }, jwtSecret, { expiresIn: "1h" });

    const customerA = await Customer.create({
      organizationId: orgAId,
      homeBranchId: branchAId,
      branchId: branchAId,
      name: "Cust A",
      phone: "9999800011",
    });

    invoiceA1 = await Invoice.create({
      organizationId: orgAId,
      branchId: branchAId,
      customerId: customerA._id,
      customerSnapshot: { name: "Cust A", phone: "9999800011" },
      invoiceNumber: "INV-PCA-001",
      status: "finalized",
      paymentStatus: "unpaid",
      subtotal: 500,
      grossPayable: 500,
      payableAmount: 500,
      paidAmount: 0,
      amountDue: 500,
      createdBy: userA._id,
      lines: [
        {
          lineType: "service",
          serviceId: new mongoose.Types.ObjectId(),
          name: "Haircut",
          quantity: 1,
          unitPrice: 500,
          lineTotal: 500,
          customerPayable: 500,
        },
      ],
    });

    invoiceA2 = await Invoice.create({
      organizationId: orgAId,
      branchId: branchAId,
      customerId: customerA._id,
      customerSnapshot: { name: "Cust A", phone: "9999800011" },
      invoiceNumber: "INV-PCA-002",
      status: "finalized",
      paymentStatus: "unpaid",
      subtotal: 800,
      grossPayable: 800,
      payableAmount: 800,
      paidAmount: 0,
      amountDue: 800,
      createdBy: userA._id,
      lines: [
        {
          lineType: "service",
          serviceId: new mongoose.Types.ObjectId(),
          name: "Color",
          quantity: 1,
          unitPrice: 800,
          lineTotal: 800,
          customerPayable: 800,
        },
      ],
    });
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("1. Two simultaneous requests with same idempotencyKey and identical payload commit only one payment", async () => {
    const key = "concurrent-same-key-1";
    const req1 = request(app)
      .post(`/api/v1/billing/invoices/${invoiceA1._id}/payments`)
      .set("Authorization", `Bearer ${tokenA}`)
      .set("x-branch-id", branchAId.toString())
      .set("Idempotency-Key", key)
      .send({ amount: 500, method: "cash" });

    const req2 = request(app)
      .post(`/api/v1/billing/invoices/${invoiceA1._id}/payments`)
      .set("Authorization", `Bearer ${tokenA}`)
      .set("x-branch-id", branchAId.toString())
      .set("Idempotency-Key", key)
      .send({ amount: 500, method: "cash" });

    const [res1, res2] = await Promise.all([req1, req2]);

    expect([200, 201]).toContain(res1.status);
    expect([200, 201]).toContain(res2.status);

    const payments = await Payment.find({
      organizationId: orgAId,
      invoiceId: invoiceA1._id,
      isDeleted: false,
    }).lean();
    expect(payments).toHaveLength(1);
    expect(payments[0].amount).toBe(500);
  });

  it("2. Two simultaneous requests with same idempotencyKey and different amounts: one succeeds and conflicting returns 409", async () => {
    const key = "concurrent-conflict-key-1";
    const req1 = request(app)
      .post(`/api/v1/billing/invoices/${invoiceA2._id}/payments`)
      .set("Authorization", `Bearer ${tokenA}`)
      .set("x-branch-id", branchAId.toString())
      .set("Idempotency-Key", key)
      .send({ amount: 300, method: "cash" });

    const req2 = request(app)
      .post(`/api/v1/billing/invoices/${invoiceA2._id}/payments`)
      .set("Authorization", `Bearer ${tokenA}`)
      .set("x-branch-id", branchAId.toString())
      .set("Idempotency-Key", key)
      .send({ amount: 400, method: "cash" });

    const [res1, res2] = await Promise.all([req1, req2]);
    const statuses = [res1.status, res2.status].sort((a, b) => a - b);

    expect([200, 201]).toContain(statuses[0]);
    expect(statuses[1]).toBe(409);

    const payments = await Payment.find({
      organizationId: orgAId,
      invoiceId: invoiceA2._id,
      isDeleted: false,
    }).lean();
    expect(payments).toHaveLength(1);
  });

  it("3. Org B cannot replay Org A's idempotencyKey against Org A's invoice", async () => {
    const res = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceA1._id}/payments`)
      .set("Authorization", `Bearer ${tokenB}`)
      .set("x-branch-id", branchBId.toString())
      .set("Idempotency-Key", "concurrent-same-key-1")
      .send({ amount: 500, method: "cash" });

    expect([403, 404]).toContain(res.status);
  });
});
