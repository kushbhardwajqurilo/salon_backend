import { describe, expect, it, beforeAll, afterAll, jest } from "@jest/globals";
import mongoose from "mongoose";
import { getIsolatedTestMongoUri } from "../testSetup.js";
import { MembershipPlan } from "../../models/memberships/membershipPlan.model.js";
import { CustomerMembership } from "../../models/memberships/customerMembership.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Organization } from "../../models/organizations/organization.model.js";
import { Service } from "../../models/services/service.model.js";
import { ServiceCategory } from "../../models/services/serviceCategory.model.js";
import { billingService } from "../../services/billing/billing.service.js";
import { membershipService } from "../../services/memberships/membership.service.js";

describe("Multi-Beneficiary Membership Purchase & Lifecycle Integration", () => {
  jest.setTimeout(45000);
  let orgId;
  let branchId;
  let payerId;
  let beneficiaryBId;
  let beneficiaryCId;
  let outsiderCustomerId;
  let planId;
  let serviceId;
  let cashierUserId;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    const testUri = getIsolatedTestMongoUri("checkout_queue_test");
    await mongoose.connect(testUri);

    await MembershipPlan.syncIndexes();
    await CustomerMembership.syncIndexes();

    // Ensure indexes for settlement event collection are created upfront so MongoDB transactions don't fail on catalog changes
    const { InvoiceSettlementEvent } = await import("../../models/incentives/invoiceSettlementEvent.model.js");
    await InvoiceSettlementEvent.syncIndexes();

    const org = await Organization.create({
      name: "Multi-Beneficiary Test Org",
      ownerEmail: `mb.owner.${Date.now()}@test.com`,
    });
    orgId = org._id;

    const branch = await Branch.create({
      organizationId: orgId,
      name: "Central Salon Branch",
      code: `CSB_${Date.now()}`,
    });
    branchId = branch._id;

    cashierUserId = new mongoose.Types.ObjectId();

    const payer = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "Payer Alice",
      phone: `+919999${Math.floor(100000 + Math.random() * 900000)}`,
      email: "alice.payer@test.com",
    });
    payerId = payer._id;

    const benB = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "Beneficiary Bob",
      phone: `+919999${Math.floor(100000 + Math.random() * 900000)}`,
      email: "bob.beneficiary@test.com",
    });
    beneficiaryBId = benB._id;

    const benC = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "Beneficiary Charlie",
      phone: `+919999${Math.floor(100000 + Math.random() * 900000)}`,
      email: "charlie.beneficiary@test.com",
    });
    beneficiaryCId = benC._id;

    const outsider = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "Outsider David",
      phone: `+919999${Math.floor(100000 + Math.random() * 900000)}`,
      email: "david.outsider@test.com",
    });
    outsiderCustomerId = outsider._id;

    // Create a 2-beneficiary maximum Family Gold Plan
    const plan = await MembershipPlan.create({
      organizationId: orgId,
      name: "Family Gold VIP",
      code: `FAM_GOLD_${Date.now()}`,
      tier: "Gold",
      price: 4999,
      validityMonths: 12,
      maxBeneficiaries: 2,
      benefits: {
        serviceDiscountPercentage: 20,
        productDiscountPercentage: 10,
        complimentaryPerks: ["Free Blowdry", "VIP Lounge"],
      },
      permittedBranchIds: [branchId],
    });
    planId = plan._id;

    // Create a service category and registered service for checkout discount verification
    const category = await ServiceCategory.create({
      organizationId: orgId,
      name: "Hair & Grooming",
    });

    const service = await Service.create({
      organizationId: orgId,
      name: "Hair Styling Deluxe",
      serviceCode: `SRV_${Date.now()}`,
      categoryId: category._id,
      duration: 45,
      pricing: {
        basePrice: 1000,
      },
      status: "active",
      isActive: true,
    });
    serviceId = service._id;
  });

  afterAll(async () => {
    await Service.deleteMany({ organizationId: orgId });
    await ServiceCategory.deleteMany({ organizationId: orgId });
    await MembershipPlan.deleteMany({ organizationId: orgId });
    await CustomerMembership.deleteMany({ organizationId: orgId });
    await Customer.deleteMany({ organizationId: orgId });
    await Branch.deleteMany({ organizationId: orgId });
    await Organization.deleteOne({ _id: orgId });
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
  });

  it("1. Rejects purchase when beneficiary count exceeds plan maxBeneficiaries", async () => {
    await expect(
      billingService.createUnifiedInvoice(
        {
          branchId,
          customerId: payerId,
          membershipLines: [
            {
              membershipPlanId: planId,
              quantity: 1,
              payerCustomerId: payerId,
              // 3 beneficiaries provided for plan with maxBeneficiaries = 2
              beneficiaryCustomerIds: [beneficiaryBId, beneficiaryCId, outsiderCustomerId],
            },
          ],
        },
        orgId,
        cashierUserId
      )
    ).rejects.toThrow(/allows at most 2 beneficiaries/);
  });

  it("2. Rejects duplicate beneficiaries in a single purchase", async () => {
    await expect(
      billingService.createUnifiedInvoice(
        {
          branchId,
          customerId: payerId,
          membershipLines: [
            {
              membershipPlanId: planId,
              quantity: 1,
              payerCustomerId: payerId,
              beneficiaryCustomerIds: [beneficiaryBId, beneficiaryBId],
            },
          ],
        },
        orgId,
        cashierUserId
      )
    ).rejects.toThrow(/Duplicate beneficiaries detected/);
  });

  it("3. Successfully creates unified invoice for 2 distinct beneficiaries and activates both upon payment", async () => {
    const draftInvoice = await billingService.createUnifiedInvoice(
      {
        branchId,
        customerId: payerId,
        membershipLines: [
          {
            membershipPlanId: planId,
            quantity: 1,
            payerCustomerId: payerId,
            beneficiaryCustomerIds: [beneficiaryBId, beneficiaryCId],
          },
        ],
      },
      orgId,
      cashierUserId
    );

    expect(draftInvoice._id).toBeDefined();
    expect(draftInvoice.status).toBe("draft");
    expect(draftInvoice.lines[0].lineType).toBe("membership");
    expect(draftInvoice.lines[0].beneficiaryCustomerIds).toHaveLength(2);

    // Prior to payment, no active membership must exist
    const priorMemberships = await CustomerMembership.find({
      organizationId: orgId,
      customerId: { $in: [beneficiaryBId, beneficiaryCId] },
      status: "active",
    });
    expect(priorMemberships).toHaveLength(0);

    // Finalize invoice before recording payment as required by billing rules
    await billingService.finalizeInvoice(
      draftInvoice._id,
      {},
      orgId,
      branchId,
      cashierUserId
    );

    // Record full payment
    const paymentResult = await billingService.recordPayment(
      draftInvoice._id,
      {
        amount: draftInvoice.payableAmount,
        paymentMethod: "card",
        referenceNote: "Multi-beneficiary test settlement",
      },
      orgId,
      branchId,
      cashierUserId
    );

    expect(paymentResult.invoice.paymentStatus).toBe("paid");

    // Both beneficiaries now have independent active membership records linked by membershipPurchaseId
    const activeMemberships = await CustomerMembership.find({
      organizationId: orgId,
      customerId: { $in: [beneficiaryBId, beneficiaryCId] },
      status: "active",
    });

    expect(activeMemberships).toHaveLength(2);

    const memB = activeMemberships.find((m) => m.customerId.toString() === beneficiaryBId.toString());
    const memC = activeMemberships.find((m) => m.customerId.toString() === beneficiaryCId.toString());

    expect(memB).toBeDefined();
    expect(memC).toBeDefined();
    expect(memB.payerCustomerId.toString()).toBe(payerId.toString());
    expect(memC.payerCustomerId.toString()).toBe(payerId.toString());
    expect(memB.membershipPurchaseId.toString()).toBe(memC.membershipPurchaseId.toString());
    expect(memB.membershipCode).not.toBe(memC.membershipCode);
  });

  it("creates and pays separate full-price invoices for beneficiaries in one purchase group", async () => {
    const separateCustomerB = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "Separate Invoice Beneficiary B",
      phone: `+919998${Math.floor(100000 + Math.random() * 900000)}`,
    });
    const separateCustomerC = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "Separate Invoice Beneficiary C",
      phone: `+919998${Math.floor(100000 + Math.random() * 900000)}`,
    });
    const membershipPurchaseId = new mongoose.Types.ObjectId();
    const startDate = new Date();
    const endDate = new Date(startDate);
    endDate.setMonth(endDate.getMonth() + 12);
    const [memberB, memberC] = await CustomerMembership.create([
      {
        organizationId: orgId,
        customerId: separateCustomerB._id,
        payerCustomerId: payerId,
        membershipPurchaseId,
        membershipPlanId: planId,
        membershipCode: `MEM-SEPARATE-B-${Date.now()}`,
        planSnapshot: {
          name: "Family Gold VIP",
          tier: "Gold",
          price: 4999,
          validityMonths: 12,
          maxBeneficiaries: 2,
          benefits: {
            serviceDiscountPercentage: 20,
            productDiscountPercentage: 10,
            complimentaryPerks: [],
          },
        },
        status: "pending_payment",
        startDate,
        endDate,
        permittedBranchIds: [branchId],
      },
      {
        organizationId: orgId,
        customerId: separateCustomerC._id,
        payerCustomerId: payerId,
        membershipPurchaseId,
        membershipPlanId: planId,
        membershipCode: `MEM-SEPARATE-C-${Date.now()}`,
        planSnapshot: {
          name: "Family Gold VIP",
          tier: "Gold",
          price: 4999,
          validityMonths: 12,
          maxBeneficiaries: 2,
          benefits: {
            serviceDiscountPercentage: 20,
            productDiscountPercentage: 10,
            complimentaryPerks: [],
          },
        },
        status: "pending_payment",
        startDate,
        endDate,
        permittedBranchIds: [branchId],
      },
    ]);

    const invoiceB = await billingService.createUnifiedInvoice(
      {
        branchId,
        customerId: payerId,
        membershipLines: [
          {
            customerMembershipId: memberB._id,
            billBeneficiarySeparately: true,
          },
        ],
      },
      orgId,
      cashierUserId,
    );
    const invoiceC = await billingService.createUnifiedInvoice(
      {
        branchId,
        customerId: payerId,
        membershipLines: [
          {
            customerMembershipId: memberC._id,
            billBeneficiarySeparately: true,
          },
        ],
      },
      orgId,
      cashierUserId,
    );

    expect(invoiceB._id.toString()).not.toBe(invoiceC._id.toString());
    expect(invoiceB.lines[0].lineTotal).toBe(4999);
    expect(invoiceC.lines[0].lineTotal).toBe(4999);
    expect(invoiceB.lines[0].customerMembershipIds.map(String)).toEqual([
      memberB._id.toString(),
    ]);
    expect(invoiceC.lines[0].customerMembershipIds.map(String)).toEqual([
      memberC._id.toString(),
    ]);
    expect(invoiceB.membershipPurchaseId).toBeFalsy();
    expect(invoiceC.membershipPurchaseId).toBeFalsy();

    await billingService.finalizeInvoice(
      invoiceB._id,
      {},
      orgId,
      branchId,
      cashierUserId,
    );
    await billingService.recordPayment(
      invoiceB._id,
      {
        amount: invoiceB.payableAmount,
        paymentMethod: "card",
      },
      orgId,
      branchId,
      cashierUserId,
    );

    const paidMemberB = await CustomerMembership.findById(memberB._id);
    const unpaidMemberC = await CustomerMembership.findById(memberC._id);
    expect(paidMemberB.status).toBe("active");
    expect(unpaidMemberC.status).toBe("pending_payment");
    expect(unpaidMemberC.invoiceId.toString()).toBe(invoiceC._id.toString());

    await billingService.cancelInvoice(
      invoiceC._id,
      "Regenerate membership invoice",
      orgId,
      branchId,
      cashierUserId,
    );
    const cancelledMemberC = await CustomerMembership.findById(memberC._id);
    expect(cancelledMemberC.invoiceId).toBeNull();

    const regeneratedInvoiceC = await billingService.createUnifiedInvoice(
      {
        branchId,
        customerId: payerId,
        membershipLines: [
          {
            customerMembershipId: memberC._id,
            billBeneficiarySeparately: true,
          },
        ],
      },
      orgId,
      cashierUserId,
    );
    expect(regeneratedInvoiceC._id.toString()).not.toBe(invoiceC._id.toString());
    const relinkedMemberC = await CustomerMembership.findById(memberC._id);
    expect(relinkedMemberC.invoiceId.toString()).toBe(
      regeneratedInvoiceC._id.toString(),
    );
  });

  it("4. Enforces privilege isolation: Payer does not receive membership discounts because payer is not a beneficiary", async () => {
    // Payer Alice visits the salon
    const payerBenefit = await membershipService.resolveActiveMembershipForCustomer(
      payerId,
      branchId,
      orgId
    );
    expect(payerBenefit).toBeNull();

    // Beneficiary Bob visits the salon
    const bobBenefit = await membershipService.resolveActiveMembershipForCustomer(
      beneficiaryBId,
      branchId,
      orgId
    );
    expect(bobBenefit).not.toBeNull();
    expect(bobBenefit.planSnapshot.benefits.serviceDiscountPercentage).toBe(20);
  });

  it("5. Individual beneficiary deactivation does not affect other beneficiaries under the same purchase", async () => {
    const bobMembership = await CustomerMembership.findOne({
      organizationId: orgId,
      customerId: beneficiaryBId,
      status: "active",
    });
    expect(bobMembership).toBeDefined();

    // Cancel Bob's membership
    await membershipService.cancelBeneficiaryMembership(
      bobMembership._id,
      { reason: "Customer requested cancellation" },
      orgId,
      cashierUserId
    );

    const bobCancelled = await CustomerMembership.findById(bobMembership._id);
    expect(bobCancelled.status).toBe("cancelled");

    // Charlie remains active and retains privileges
    const charlieMembership = await CustomerMembership.findOne({
      organizationId: orgId,
      customerId: beneficiaryCId,
      status: "active",
    });
    expect(charlieMembership).toBeDefined();
    expect(charlieMembership.status).toBe("active");
  });

  it("6. Supports beneficiary suspension and reactivation lifecycle transitions", async () => {
    const charlieMembership = await CustomerMembership.findOne({
      organizationId: orgId,
      customerId: beneficiaryCId,
      status: "active",
    });

    // Suspend Charlie
    await membershipService.suspendBeneficiaryMembership(
      charlieMembership._id,
      { reason: "Temporary travel suspension" },
      orgId,
      cashierUserId
    );

    const suspendedMem = await CustomerMembership.findById(charlieMembership._id);
    expect(suspendedMem.status).toBe("suspended");
    expect(suspendedMem.suspensionReason).toBe("Temporary travel suspension");

    // Suspended customer receives NO active benefits
    const suspendedBenefit = await membershipService.resolveActiveMembershipForCustomer(
      beneficiaryCId,
      branchId,
      orgId
    );
    expect(suspendedBenefit).toBeNull();

    // Reactivate Charlie
    await membershipService.reactivateBeneficiaryMembership(
      charlieMembership._id,
      orgId,
      cashierUserId
    );

    const reactivatedMem = await CustomerMembership.findById(charlieMembership._id);
    expect(reactivatedMem.status).toBe("active");
    expect(reactivatedMem.suspensionReason).toBeNull();
  });

  it("7. Duplicates membership plan safely with inactive status and decoupled unique code", async () => {
    const duplicate = await membershipService.duplicatePlan(planId, orgId, cashierUserId);
    expect(duplicate._id).toBeDefined();
    expect(duplicate.name).toBe("Family Gold VIP (Copy)");
    expect(duplicate.isActive).toBe(false);
    expect(duplicate.maxBeneficiaries).toBe(2);
    expect(duplicate.code).not.toBe(planId.code);
  });

  it("8. Multi-member purchase with independent beneficiary benefit overrides creates distinct benefits per member and applies correct discount during checkout", async () => {
    // Beneficiary B gets 25% service discount override, Beneficiary C gets 10% service discount override
    const draftInvoice = await billingService.createUnifiedInvoice(
      {
        branchId,
        customerId: beneficiaryBId, // In-cart service customer is Beneficiary B
        membershipLines: [
          {
            membershipPlanId: planId, // base plan has 15% discount
            quantity: 1,
            payerCustomerId: payerId,
            beneficiaries: [
              {
                customerId: beneficiaryBId,
                benefits: {
                  serviceDiscountPercentage: 25,
                  productDiscountPercentage: 15,
                  complimentaryPerks: ["Free Deluxe Head Massage"],
                },
              },
              {
                customerId: beneficiaryCId,
                benefits: {
                  serviceDiscountPercentage: 10,
                  productDiscountPercentage: 5,
                  complimentaryPerks: ["Free Standard Drink"],
                },
              },
            ],
          },
        ],
        serviceLines: [
          {
            serviceId,
            quantity: 1,
          },
        ],
      },
      orgId,
      cashierUserId
    );

    expect(draftInvoice._id).toBeDefined();
    expect(draftInvoice.lines).toHaveLength(2);

    const memLine = draftInvoice.lines.find((l) => l.lineType === "membership");
    const srvLine = draftInvoice.lines.find((l) => l.lineType === "service");

    expect(memLine.beneficiaryCustomerIds).toHaveLength(2);
    expect(memLine.beneficiaryOverrides).toHaveLength(2);

    // Verify service line receives the 25% discount overridden for Beneficiary B (instead of base plan's 15%)
    // Service basePrice is 1000 => 25% discount is 250
    expect(srvLine.isDiscountedByMembership).toBe(true);
    expect(srvLine.membershipDiscountAmount).toBe(250);
    expect(srvLine.customerPayable).toBe(750);

    // Finalize and pay invoice to trigger atomic activation
    await billingService.finalizeInvoice(
      draftInvoice._id,
      {},
      orgId,
      branchId,
      cashierUserId
    );
    await billingService.recordPayment(
      draftInvoice._id,
      {
        amount: draftInvoice.payableAmount,
        paymentMethod: "card",
      },
      orgId,
      branchId,
      cashierUserId
    );

    // Verify both CustomerMemberships were created with distinct benefits
    const memberBRecord = await CustomerMembership.findOne({
      organizationId: orgId,
      customerId: beneficiaryBId,
      invoiceId: draftInvoice._id,
    });
    const memberCRecord = await CustomerMembership.findOne({
      organizationId: orgId,
      customerId: beneficiaryCId,
      invoiceId: draftInvoice._id,
    });

    expect(memberBRecord).toBeDefined();
    expect(memberBRecord.status).toBe("active");
    expect(memberBRecord.planSnapshot.benefits.serviceDiscountPercentage).toBe(25);
    expect(memberBRecord.planSnapshot.benefits.complimentaryPerks).toContain("Free Deluxe Head Massage");

    expect(memberCRecord).toBeDefined();
    expect(memberCRecord.status).toBe("active");
    expect(memberCRecord.planSnapshot.benefits.serviceDiscountPercentage).toBe(10);
    expect(memberCRecord.planSnapshot.benefits.complimentaryPerks).toContain("Free Standard Drink");
  });

  it("9. Post-sale Add Beneficiary respects maxCapacity, rejects exceeding capacity, and prevents duplicate members", async () => {
    // Create a plan with maxBeneficiaries = 3
    const threeMemberPlan = await membershipService.createPlan(
      {
        name: "Triple Privilege Family Pass",
        price: 3000,
        validityMonths: 12,
        tier: "Gold",
        maxBeneficiaries: 3,
        benefits: {
          serviceDiscountPercentage: 20,
        },
      },
      orgId,
      cashierUserId
    );

    // Initial purchase with 1 beneficiary (beneficiaryBId)
    const initialInvoice = await billingService.createUnifiedInvoice(
      {
        branchId,
        customerId: payerId,
        membershipLines: [
          {
            membershipPlanId: threeMemberPlan._id,
            payerCustomerId: payerId,
            beneficiaryCustomerIds: [beneficiaryBId],
            quantity: 1,
          },
        ],
      },
      orgId,
      cashierUserId
    );

    await billingService.finalizeInvoice(initialInvoice._id, {}, orgId, branchId, cashierUserId);
    await billingService.recordPayment(
      initialInvoice._id,
      { amount: initialInvoice.payableAmount, paymentMethod: "card" },
      orgId,
      branchId,
      cashierUserId
    );

    const firstMembership = await CustomerMembership.findOne({
      organizationId: orgId,
      customerId: beneficiaryBId,
      invoiceId: initialInvoice._id,
    });
    expect(firstMembership).toBeDefined();

    // Check initial purchase group: 1 of 3 enrolled
    let group = await membershipService.getMembershipPurchaseGroup(firstMembership._id, orgId);
    expect(group.maxBeneficiaries).toBe(3);
    expect(group.enrolledCount).toBe(1);
    expect(group.availableSlots).toBe(2);
    expect(group.isCapacityReached).toBe(false);

    // Add 2nd member (beneficiaryCId)
    const secondMembership = await membershipService.addBeneficiaryToMembership(
      firstMembership._id,
      {
        customerId: beneficiaryCId,
        benefitsOverride: { serviceDiscountPercentage: 15 },
      },
      orgId,
      cashierUserId
    );
    expect(secondMembership._id).toBeDefined();
    expect(secondMembership.status).toBe("active");
    expect(secondMembership.membershipPurchaseId.toString()).toBe(firstMembership.membershipPurchaseId.toString());
    expect(secondMembership.planSnapshot.benefits.serviceDiscountPercentage).toBe(15);

    // Re-attempting to add 2nd member again must be rejected as duplicate
    await expect(
      membershipService.addBeneficiaryToMembership(
        firstMembership._id,
        { customerId: beneficiaryCId },
        orgId,
        cashierUserId
      )
    ).rejects.toThrow("Customer is already an enrolled beneficiary of this membership");

    // Add 3rd member (payerId as 3rd beneficiary)
    const thirdMembership = await membershipService.addBeneficiaryToMembership(
      firstMembership._id,
      { customerId: payerId },
      orgId,
      cashierUserId
    );
    expect(thirdMembership._id).toBeDefined();

    // Group capacity should now be 3 of 3 (Full)
    group = await membershipService.getMembershipPurchaseGroup(firstMembership._id, orgId);
    expect(group.enrolledCount).toBe(3);
    expect(group.availableSlots).toBe(0);
    expect(group.isCapacityReached).toBe(true);

    // Attempting to add 4th member must be rejected transactionally
    const extraCustomer = await Customer.create({
      organizationId: orgId,
      homeBranchId: branchId,
      name: "Extra Candidate",
      phone: `99999${Date.now().toString().slice(-5)}`,
      gender: "female",
    });

    await expect(
      membershipService.addBeneficiaryToMembership(
        firstMembership._id,
        { customerId: extraCustomer._id },
        orgId,
        cashierUserId
      )
    ).rejects.toThrow(/Membership capacity reached/);
  });
});
