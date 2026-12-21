import { BillingService } from "../../services/billing/billing.service.js";

describe("Loyalty Redemption Eligibility for Subscription & Membership Purchases", () => {
  let billingService;

  beforeEach(() => {
    billingService = new BillingService();
  });

  test("1. Subscription purchase line of ₹20,000 with ₹30 loyalty discount reconciles exactly", () => {
    const lines = [
      {
        lineType: "subscription",
        name: "Annual Bridal Package",
        unitPrice: 20000,
        quantity: 1,
        lineTotal: 20000,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 0,
      },
    ];

    const preTotals = billingService.calculateInvoiceTotals(lines, 0);
    expect(preTotals.payableAmount).toBe(20000);

    const loyaltyDiscount = 30;
    const totals = billingService.calculateInvoiceTotals(lines, loyaltyDiscount);

    expect(lines[0].discountAmount).toBe(30);
    expect(lines[0].customerPayable).toBe(19970);
    expect(totals.subtotal).toBe(20000);
    expect(totals.discountTotal).toBe(30);
    expect(totals.grossPayable).toBe(19970);
    expect(totals.payableAmount).toBe(19970);
  });

  test("2. Membership purchase line receives loyalty discount and never membership benefit discount", () => {
    const lines = [
      {
        lineType: "membership",
        name: "Gold Membership",
        unitPrice: 5000,
        quantity: 1,
        lineTotal: 5000,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        // Even if accidentally populated, membership benefit discount must not apply to purchase lines
        membershipDiscountAmount: 500,
      },
    ];

    expect(billingService.getLineMembershipDiscount(lines[0])).toBe(0);

    const preTotals = billingService.calculateInvoiceTotals(lines, 0);
    expect(preTotals.payableAmount).toBe(5000);
    expect(preTotals.discountTotal).toBe(0);

    const totals = billingService.calculateInvoiceTotals(lines, 100);
    expect(lines[0].discountAmount).toBe(100);
    expect(lines[0].customerPayable).toBe(4900);
    expect(totals.discountTotal).toBe(100);
    expect(totals.payableAmount).toBe(4900);
  });

  test("3. Subscription-covered service lines receive zero loyalty discount", () => {
    const lines = [
      {
        lineType: "service",
        name: "Covered Facial",
        unitPrice: 1500,
        quantity: 1,
        lineTotal: 1500,
        isCoveredBySubscription: true,
        subscriptionCoveredAmount: 1500,
        membershipDiscountAmount: 0,
      },
      {
        lineType: "subscription",
        name: "New Package",
        unitPrice: 10000,
        quantity: 1,
        lineTotal: 10000,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 0,
      },
    ];

    const totals = billingService.calculateInvoiceTotals(lines, 50);

    expect(lines[0].discountAmount).toBe(0);
    expect(lines[0].customerPayable).toBe(0);
    expect(lines[1].discountAmount).toBe(50);
    expect(lines[1].customerPayable).toBe(9950);
    expect(totals.subscriptionCoveredAmount).toBe(1500);
    expect(totals.discountTotal).toBe(50);
    expect(totals.payableAmount).toBe(9950);
  });

  test("4. Mixed invoice allocates loyalty discount only across eligible uncovered lines and reconciles", () => {
    const lines = [
      {
        lineType: "subscription",
        name: "Package Plan",
        unitPrice: 2000,
        quantity: 1,
        lineTotal: 2000,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 0,
      },
      {
        lineType: "membership",
        name: "Silver Membership",
        unitPrice: 1000,
        quantity: 1,
        lineTotal: 1000,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 0,
      },
      {
        lineType: "service",
        name: "Hair Spa",
        unitPrice: 600,
        quantity: 1,
        lineTotal: 600,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 60, // 10% member benefit -> net 540
      },
      {
        lineType: "product",
        name: "Shampoo",
        unitPrice: 460,
        quantity: 1,
        lineTotal: 460,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 0,
      },
      {
        lineType: "service",
        name: "Covered Haircut",
        unitPrice: 500,
        quantity: 1,
        lineTotal: 500,
        isCoveredBySubscription: true,
        subscriptionCoveredAmount: 500,
        membershipDiscountAmount: 0,
      },
    ];

    // Eligible pool = 2000 + 1000 + 540 + 460 = 4000
    const preTotals = billingService.calculateInvoiceTotals(lines, 0);
    expect(preTotals.payableAmount).toBe(4000);
    expect(preTotals.subscriptionCoveredAmount).toBe(500);
    expect(preTotals.discountTotal).toBe(60);

    // Loyalty discount of 200 = 5% of 4000
    const totals = billingService.calculateInvoiceTotals(lines, 200);

    expect(lines[0].discountAmount).toBe(100);
    expect(lines[0].customerPayable).toBe(1900);
    expect(lines[1].discountAmount).toBe(50);
    expect(lines[1].customerPayable).toBe(950);
    expect(lines[2].discountAmount).toBe(87); // 60 membership + 27 loyalty
    expect(lines[2].customerPayable).toBe(513);
    expect(lines[3].discountAmount).toBe(23);
    expect(lines[3].customerPayable).toBe(437);
    expect(lines[4].discountAmount).toBe(0);
    expect(lines[4].customerPayable).toBe(0);

    const sumLinePayable = Number(
      lines.reduce((acc, l) => acc + l.customerPayable, 0).toFixed(2),
    );
    const sumLineDiscount = Number(
      lines.reduce((acc, l) => acc + l.discountAmount, 0).toFixed(2),
    );

    expect(sumLineDiscount).toBe(260); // 60 membership + 200 loyalty
    expect(totals.discountTotal).toBe(sumLineDiscount);
    expect(totals.payableAmount).toBe(sumLinePayable);
    expect(totals.payableAmount).toBe(3800);
  });

  test("5. Zero eligible balance allocates zero discount and leaves payable at zero", () => {
    const lines = [
      {
        lineType: "service",
        name: "Fully Covered Service",
        unitPrice: 1200,
        quantity: 1,
        lineTotal: 1200,
        isCoveredBySubscription: true,
        subscriptionCoveredAmount: 1200,
        membershipDiscountAmount: 0,
      },
    ];

    const preTotals = billingService.calculateInvoiceTotals(lines, 0);
    expect(preTotals.payableAmount).toBe(0);

    const totals = billingService.calculateInvoiceTotals(lines, 50);
    expect(lines[0].discountAmount).toBe(0);
    expect(lines[0].customerPayable).toBe(0);
    expect(totals.discountTotal).toBe(0);
    expect(totals.payableAmount).toBe(0);
  });

  test("6. Proportional allocation reconciles exactly with paise rounding", () => {
    const lines = [
      {
        lineType: "subscription",
        name: "Plan A",
        unitPrice: 100,
        quantity: 1,
        lineTotal: 100,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 0,
      },
      {
        lineType: "membership",
        name: "Plan B",
        unitPrice: 100,
        quantity: 1,
        lineTotal: 100,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 0,
      },
      {
        lineType: "service",
        name: "Service C",
        unitPrice: 100,
        quantity: 1,
        lineTotal: 100,
        isCoveredBySubscription: false,
        subscriptionCoveredAmount: 0,
        membershipDiscountAmount: 0,
      },
    ];

    // 10 / 3 = 3.3333... -> should allocate 3.33, 3.33, 3.34 = 10.00
    const totals = billingService.calculateInvoiceTotals(lines, 10);
    const sumDiscounts = Number(
      lines.reduce((acc, l) => acc + l.discountAmount, 0).toFixed(2),
    );
    const sumPayable = Number(
      lines.reduce((acc, l) => acc + l.customerPayable, 0).toFixed(2),
    );

    expect(sumDiscounts).toBe(10);
    expect(totals.discountTotal).toBe(10);
    expect(sumPayable).toBe(290);
    expect(totals.payableAmount).toBe(290);
  });
});
