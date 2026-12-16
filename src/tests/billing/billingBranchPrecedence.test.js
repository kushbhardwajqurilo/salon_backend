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
import { Appointment } from "../../../src/models/appointments/appointment.model.js";

jest.spyOn(redis, "get").mockResolvedValue(null);
jest.spyOn(redis, "setex").mockResolvedValue("OK");

describe("Billing Branch Precedence Integration (listInvoices & getCheckoutQueue)", () => {
  jest.setTimeout(45000);

  let orgAId, orgBId;
  let branchAId, branchBId, orgBBranchId;
  let branchAToken, orgWideToken, noPermToken;
  let invoiceA, invoiceB;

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
      Appointment.deleteMany({}),
    ]);

    const orgA = await Organization.create({
      name: "Org A Billing",
      ownerEmail: "ownera-bp@example.com",
      status: "active",
    });
    const orgB = await Organization.create({
      name: "Org B Billing",
      ownerEmail: "ownerb-bp@example.com",
      status: "active",
    });
    orgAId = orgA._id;
    orgBId = orgB._id;

    const branchA = await Branch.create({
      organizationId: orgAId,
      name: "Branch A",
      code: "BRA",
      isActive: true,
    });
    const branchB = await Branch.create({
      organizationId: orgAId,
      name: "Branch B",
      code: "BRB",
      isActive: true,
    });
    const branchOrgB = await Branch.create({
      organizationId: orgBId,
      name: "Org B Branch",
      code: "OBB",
      isActive: true,
    });
    branchAId = branchA._id;
    branchBId = branchB._id;
    orgBBranchId = branchOrgB._id;

    const permBillingView = await Permission.create({
      key: "billing.view",
      name: "billing.view",
      description: "View billing invoices",
      action: "view",
      module: "billing",
      isActive: true,
    });
    const permBillingCheckout = await Permission.create({
      key: "billing.checkout",
      name: "billing.checkout",
      description: "Perform POS checkout",
      action: "checkout",
      module: "billing",
      isActive: true,
    });

    const roleStaff = await Role.create({
      organizationId: orgAId,
      name: "billing_staff",
      displayName: "Billing Staff",
      permissions: [permBillingView._id, permBillingCheckout._id],
      isActive: true,
    });
    const roleOwner = await Role.create({
      organizationId: orgAId,
      name: "owner",
      displayName: "Owner",
      permissions: [permBillingView._id, permBillingCheckout._id],
      isSystem: true,
      isActive: true,
    });
    const roleNoPerm = await Role.create({
      organizationId: orgAId,
      name: "no_billing",
      displayName: "No Billing",
      permissions: [],
      isActive: true,
    });

    const branchAUser = await User.create({
      organizationId: orgAId,
      name: "Branch A User",
      email: "brancha-bp@example.com",
      phone: "9999900011",
      password: "Password123!",
      role: roleStaff._id,
      branchAccess: [{ branchId: branchAId, branchName: "Branch A" }],
      isActive: true,
    });
    const orgWideUser = await User.create({
      organizationId: orgAId,
      name: "Org Wide User",
      email: "orgwide-bp@example.com",
      phone: "9999900012",
      password: "Password123!",
      role: roleOwner._id,
      hasOrgWideAccess: true,
      branchAccess: [],
      isActive: true,
    });
    const noPermUser = await User.create({
      organizationId: orgAId,
      name: "No Perm User",
      email: "noperm-bp@example.com",
      phone: "9999900013",
      password: "Password123!",
      role: roleNoPerm._id,
      branchAccess: [{ branchId: branchAId, branchName: "Branch A" }],
      isActive: true,
    });

    const jwtSecret = env.JWT_SECRET || env.JWT_ACCESS_SECRET;
    branchAToken = jwt.sign(
      { id: branchAUser._id.toString() },
      jwtSecret,
      { expiresIn: "1h" }
    );
    orgWideToken = jwt.sign(
      { id: orgWideUser._id.toString() },
      jwtSecret,
      { expiresIn: "1h" }
    );
    noPermToken = jwt.sign(
      { id: noPermUser._id.toString() },
      jwtSecret,
      { expiresIn: "1h" }
    );

    const customerA = await Customer.create({
      organizationId: orgAId,
      homeBranchId: branchAId,
      branchId: branchAId,
      name: "Cust A",
      phone: "9999900001",
    });
    const customerB = await Customer.create({
      organizationId: orgAId,
      homeBranchId: branchBId,
      branchId: branchBId,
      name: "Cust B",
      phone: "9999900002",
    });

    invoiceA = await Invoice.create({
      organizationId: orgAId,
      branchId: branchAId,
      customerId: customerA._id,
      customerSnapshot: { name: "Cust A", phone: "9999900001" },
      invoiceNumber: "INV-BPA-001",
      status: "finalized",
      paymentStatus: "paid",
      subtotal: 500,
      grossPayable: 500,
      payableAmount: 500,
      paidAmount: 500,
      amountDue: 0,
      createdBy: branchAUser._id,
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

    invoiceB = await Invoice.create({
      organizationId: orgAId,
      branchId: branchBId,
      customerId: customerB._id,
      customerSnapshot: { name: "Cust B", phone: "9999900002" },
      invoiceNumber: "INV-BPB-001",
      status: "finalized",
      paymentStatus: "paid",
      subtotal: 700,
      grossPayable: 700,
      payableAmount: 700,
      paidAmount: 700,
      amountDue: 0,
      createdBy: orgWideUser._id,
      lines: [
        {
          lineType: "service",
          serviceId: new mongoose.Types.ObjectId(),
          name: "Color",
          quantity: 1,
          unitPrice: 700,
          lineTotal: 700,
          customerPayable: 700,
        },
      ],
    });
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("Branch A user requesting ?branchId=BranchB on /invoices is rejected (403) or scoped to Branch A", async () => {
    const res = await request(app)
      .get(`/api/v1/billing/invoices?branchId=${branchBId.toString()}`)
      .set("Authorization", `Bearer ${branchAToken}`);

    expect(res.status).toBe(403);
  });

  it("Branch A user requesting ?branchId=BranchA on /invoices receives Branch A data", async () => {
    const res = await request(app)
      .get(`/api/v1/billing/invoices?branchId=${branchAId.toString()}`)
      .set("Authorization", `Bearer ${branchAToken}`);

    expect(res.status).toBe(200);
    const ids = res.body.data.map((inv) => inv._id.toString());
    expect(ids).toContain(invoiceA._id.toString());
    expect(ids).not.toContain(invoiceB._id.toString());
  });

  it("Organization-wide user requesting ?branchId=BranchB on /invoices receives Branch B data", async () => {
    const res = await request(app)
      .get(`/api/v1/billing/invoices?branchId=${branchBId.toString()}`)
      .set("Authorization", `Bearer ${orgWideToken}`);

    expect(res.status).toBe(200);
    const ids = res.body.data.map((inv) => inv._id.toString());
    expect(ids).toContain(invoiceB._id.toString());
    expect(ids).not.toContain(invoiceA._id.toString());
  });

  it("Organization-wide user requesting foreign-org branch on /invoices is rejected (404)", async () => {
    const res = await request(app)
      .get(`/api/v1/billing/invoices?branchId=${orgBBranchId.toString()}`)
      .set("Authorization", `Bearer ${orgWideToken}`);

    expect(res.status).toBe(404);
  });

  it("Branch A user requesting ?branchId=BranchB on /checkout-queue is rejected (403)", async () => {
    const res = await request(app)
      .get(`/api/v1/billing/checkout-queue?branchId=${branchBId.toString()}`)
      .set("Authorization", `Bearer ${branchAToken}`);

    expect(res.status).toBe(403);
  });

  it("Denies access when user lacks billing.view / billing.checkout", async () => {
    const res = await request(app)
      .get("/api/v1/billing/invoices")
      .set("Authorization", `Bearer ${noPermToken}`)
      .set("x-branch-id", branchAId.toString());

    expect(res.status).toBe(403);
  });
});
