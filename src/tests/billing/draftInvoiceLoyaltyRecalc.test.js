import { jest } from "@jest/globals";
import { BillingService } from "../../services/billing/billing.service.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { productRepository } from "../../repositories/inventory/product.repository.js";
import { inventoryService } from "../../services/inventory/inventory.service.js";
import { loyaltyService } from "../../services/loyalty/loyalty.service.js";

describe("Draft Invoice Loyalty Recalculation on Line Updates", () => {
  let billingService;
  let mockInvoice;
  let previewSpy;
  let commitSpy;
  let findProductSpy;
  let reserveStockSpy;
  let findInvoiceSpy;

  const orgId = "org-1";
  const branchId = "branch-1";
  const userId = "user-1";
  const customerId = "cust-1";
  const invoiceId = "inv-1";

  beforeEach(() => {
    billingService = new BillingService();
    mockInvoice = {
      _id: invoiceId,
      organizationId: orgId,
      branchId,
      customerId,
      status: "draft",
      amountPaid: 0,
      discountTotal: 50,
      loyaltyRedeemedPoints: 50,
      loyaltyDiscountAmount: 50,
      loyaltyTransactionId: null,
      subtotal: 1000,
      grossPayable: 950,
      subscriptionCoveredAmount: 0,
      payableAmount: 950,
      amountDue: 950,
      paymentStatus: "unpaid",
      coverageRevision: 0,
      lines: [
        {
          lineType: "product",
          productId: "prod-1",
          name: "Serum",
          quantity: 1,
          unitPrice: 1000,
          lineTotal: 1000,
          isCoveredBySubscription: false,
          subscriptionCoveredAmount: 0,
          membershipDiscountAmount: 0,
          discountAmount: 50,
          customerPayable: 950,
        },
      ],
      save: jest.fn().mockResolvedValue(true),
    };

    findInvoiceSpy = jest
      .spyOn(Invoice, "findOne")
      .mockResolvedValue(mockInvoice);

    findProductSpy = jest
      .spyOn(productRepository, "findById")
      .mockImplementation(async (id) => ({
        _id: id,
        name: "Serum",
        sku: "SER-1",
        stockUnit: "bottle",
        status: "active",
        usageType: "retail_sale",
        costPrice: 200,
        sellingPrice: id === "prod-low" ? 200 : 1000,
      }));

    reserveStockSpy = jest
      .spyOn(inventoryService, "reserveStockForInvoice")
      .mockResolvedValue(true);

    // Simple preview mock: cap loyalty at 10% of eligible bill amount (1 point = ₹1)
    previewSpy = jest
      .spyOn(loyaltyService, "previewRedemption")
      .mockImplementation(async (_custId, eligibleAmount, requestedPoints) => {
        const maxPoints = Math.floor(eligibleAmount * 0.1);
        const applied = Math.min(requestedPoints, maxPoints);
        return {
          appliedPoints: applied,
          appliedDiscount: applied,
        };
      });

    commitSpy = jest
      .spyOn(loyaltyService, "commitRedemption")
      .mockResolvedValue({ _id: "tx-123" });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("Test A — Line amount changes recalculate loyalty preview without passing redeemLoyaltyPoints", async () => {
    const updated = await billingService.updateDraftInvoice(
      invoiceId,
      { productLines: [{ productId: "prod-low", quantity: 1 }] },
      orgId,
      branchId,
      userId,
    );

    expect(previewSpy).toHaveBeenCalledWith(customerId, 200, 50, orgId);
    expect(updated.subtotal).toBe(200);
    expect(updated.loyaltyRedeemedPoints).toBe(20);
    expect(updated.loyaltyDiscountAmount).toBe(20);
    expect(updated.discountTotal).toBe(20);
    expect(updated.payableAmount).toBe(180);
    expect(commitSpy).not.toHaveBeenCalled();
  });

  test("Test B — Removing all eligible lines resets stale points and discount to zero", async () => {
    const updated = await billingService.updateDraftInvoice(
      invoiceId,
      { productLines: [] },
      orgId,
      branchId,
      userId,
    );

    expect(previewSpy).not.toHaveBeenCalled();
    expect(updated.subtotal).toBe(0);
    expect(updated.loyaltyRedeemedPoints).toBe(0);
    expect(updated.loyaltyDiscountAmount).toBe(0);
    expect(updated.loyaltyTransactionId).toBeNull();
    expect(updated.discountTotal).toBe(0);
    expect(updated.payableAmount).toBe(0);
    expect(commitSpy).not.toHaveBeenCalled();
  });

  test("Test C — Subscription-covered service line is excluded from loyalty eligibility", async () => {
    mockInvoice.lines = [
      {
        lineType: "service",
        name: "Covered Facial",
        quantity: 1,
        unitPrice: 1000,
        lineTotal: 1000,
        isCoveredBySubscription: true,
        subscriptionCoveredAmount: 1000,
        membershipDiscountAmount: 0,
        discountAmount: 0,
        customerPayable: 0,
      },
    ];

    const updated = await billingService.updateDraftInvoice(
      invoiceId,
      { productLines: [] },
      orgId,
      branchId,
      userId,
    );

    expect(previewSpy).not.toHaveBeenCalled();
    expect(updated.subscriptionCoveredAmount).toBe(1000);
    expect(updated.loyaltyRedeemedPoints).toBe(0);
    expect(updated.loyaltyDiscountAmount).toBe(0);
    expect(updated.payableAmount).toBe(0);
  });

  test("Test D — Membership benefit discount reduces eligible balance before loyalty preview", async () => {
    mockInvoice.lines = [
      {
        lineType: "service",
        name: "Hair Spa",
        quantity: 1,
        unitPrice: 600,
        lineTotal: 600,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 100, // net eligible 500
        discountAmount: 100,
        customerPayable: 500,
      },
    ];

    const updated = await billingService.updateDraftInvoice(
      invoiceId,
      { productLines: [] },
      orgId,
      branchId,
      userId,
    );

    // 10% cap on 500 net eligible = 50
    expect(previewSpy).toHaveBeenCalledWith(customerId, 500, 50, orgId);
    expect(updated.loyaltyRedeemedPoints).toBe(50);
    expect(updated.loyaltyDiscountAmount).toBe(50);
    expect(updated.discountTotal).toBe(150);
    expect(updated.payableAmount).toBe(450);
  });

  test("Test E — Manual discount change recalculates loyalty preview without explicit redeemLoyaltyPoints", async () => {
    // discountTotal includes manual discount; setting it to 700 leaves eligible 300
    const updated = await billingService.updateDraftInvoice(
      invoiceId,
      { discountTotal: 700 },
      orgId,
      branchId,
      userId,
    );

    expect(previewSpy).toHaveBeenCalledWith(customerId, 300, 50, orgId);
    expect(updated.loyaltyRedeemedPoints).toBe(30);
    expect(updated.loyaltyDiscountAmount).toBe(30);
    expect(updated.invoiceDiscountsTotal).toBe(700);
    expect(updated.appliedDiscounts).toHaveLength(1);
    expect(updated.appliedDiscounts[0].calculatedAmount).toBe(700);
    expect(updated.discountTotal).toBe(730);
    expect(updated.payableAmount).toBe(270);
  });

  test("Test F — Multiple draft updates never commit loyalty point deductions", async () => {
    await billingService.updateDraftInvoice(
      invoiceId,
      { productLines: [{ productId: "prod-low", quantity: 1 }] },
      orgId,
      branchId,
      userId,
    );
    await billingService.updateDraftInvoice(
      invoiceId,
      { productLines: [{ productId: "prod-1", quantity: 1 }] },
      orgId,
      branchId,
      userId,
    );
    await billingService.updateDraftInvoice(
      invoiceId,
      { productLines: [] },
      orgId,
      branchId,
      userId,
    );

    expect(commitSpy).not.toHaveBeenCalled();
    expect(findInvoiceSpy).toHaveBeenCalledTimes(3);
    expect(findProductSpy).toHaveBeenCalled();
    expect(reserveStockSpy).toHaveBeenCalledTimes(3);
  });
});
