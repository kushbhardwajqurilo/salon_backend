import { buildSubscriptionUsageValuation } from "../../utils/subscriptionUsageValuation.js";

describe("SubscriptionUsage valuation snapshots", () => {
  test("builds paise and unit-price snapshots from an invoice total", () => {
    const result = buildSubscriptionUsageValuation({
      value: 450,
      quantity: 2,
      source: "invoice_line",
      capturedAt: new Date("2026-12-19T00:00:00Z"),
    });

    expect(result).toEqual({
      valuePaise: 45000,
      unitPriceSnapshot: 225,
      valuationSource: "invoice_line",
      valuationCapturedAt: new Date("2026-12-19T00:00:00Z"),
    });
  });

  test("builds a total from an appointment unit-price snapshot", () => {
    const result = buildSubscriptionUsageValuation({
      unitPrice: 275,
      quantity: 3,
      source: "appointment_service",
    });

    expect(result.valuePaise).toBe(82500);
    expect(result.unitPriceSnapshot).toBe(275);
    expect(result.valuationSource).toBe("appointment_service");
  });

  test("rejects missing and invalid valuation inputs", () => {
    expect(
      buildSubscriptionUsageValuation({
        value: null,
        unitPrice: undefined,
        quantity: 1,
        source: "invoice_line",
      }),
    ).toBeNull();
    expect(
      buildSubscriptionUsageValuation({
        value: "not-a-number",
        quantity: 1,
        source: "invoice_line",
      }),
    ).toBeNull();
  });
});
