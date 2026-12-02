import { describe, expect, it, jest, beforeEach } from "@jest/globals";
import mongoose from "mongoose";

const mockHasUserPermission = jest.fn().mockResolvedValue(true);
const mockLedgerAggregate = jest.fn();
const mockLedgerFindOne = jest.fn();
const mockLedgerCreate = jest.fn();
const mockObligationAggregate = jest.fn();
const mockSchemeAggregate = jest.fn();
const mockInvoiceFind = jest.fn();

jest.unstable_mockModule("../../middleware/rbac.js", () => ({
  hasUserPermission: mockHasUserPermission,
  authorize: () => (_req, _res, next) => next(),
}));

const {
  IncentiveLedger,
  PAYABLE_FULFILLMENT_STATUSES,
} = await import("../../models/incentives/incentiveLedger.model.js");
const { IncentiveRecoveryObligation } = await import(
  "../../models/incentives/incentiveRecoveryObligation.model.js"
);
const { IncentiveScheme } = await import(
  "../../models/incentives/incentiveScheme.model.js"
);
const { Invoice } = await import("../../models/billing/invoice.model.js");
const { listLedgerSchema } = await import(
  "../../validation/incentives/incentives.validation.js"
);
const { getIncentivesSummary } = await import(
  "../../controllers/incentives/incentives.controller.js"
);
const { appendOnlyWriteBoundaryService } = await import(
  "../../services/incentives/appendOnlyWriteBoundary.service.js"
);

describe("Payable incentive statuses & snapshot persistence unit tests", () => {
  const orgId = new mongoose.Types.ObjectId();
  const branchId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  const schemeId = new mongoose.Types.ObjectId();

  beforeEach(() => {
    jest.restoreAllMocks();
    mockHasUserPermission.mockResolvedValue(true);
  });

  it("defines PAYABLE_FULFILLMENT_STATUSES with confirmed and not_applicable", () => {
    expect(PAYABLE_FULFILLMENT_STATUSES).toEqual(["confirmed", "not_applicable"]);
  });

  it("includes both confirmed and not_applicable accruals in getIncentivesSummary aggregation", async () => {
    jest
      .spyOn(IncentiveLedger, "aggregate")
      .mockImplementation(async (pipeline) => {
        const match = pipeline?.[0]?.$match || {};
        if (match.entryType === "ACCRUAL") return [{ _id: null, total: 1480000 }];
        if (match.entryType === "CLAWBACK") return [{ _id: null, total: 0 }];
        return [];
      });
    jest.spyOn(IncentiveRecoveryObligation, "aggregate").mockResolvedValue([]);
    jest.spyOn(IncentiveScheme, "aggregate").mockResolvedValue([]);
    jest.spyOn(Invoice, "find").mockReturnValue({
      select: () => ({ lean: async () => [] }),
    });

    const json = jest.fn();
    const res = { json };
    const next = jest.fn();

    await getIncentivesSummary(
      {
        user: { id: "user-1", organizationId: orgId, hasOrgWideAccess: true },
        query: {},
      },
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    const accrualCall = IncentiveLedger.aggregate.mock.calls.find(
      ([pipeline]) => pipeline?.[0]?.$match?.entryType === "ACCRUAL",
    );
    expect(accrualCall).toBeDefined();
    expect(accrualCall[0][0].$match.fulfillmentStatus).toEqual({
      $in: ["confirmed", "not_applicable"],
    });
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          totalAccruedPaise: 1480000,
          netAccruedPaise: 1480000,
        }),
      }),
    );
  });

  it("allows fulfillmentStatus=not_applicable in listLedgerSchema validation", () => {
    const valid = listLedgerSchema.safeParse({
      query: { fulfillmentStatus: "not_applicable" },
    });
    expect(valid.success).toBe(true);

    const invalid = listLedgerSchema.safeParse({
      query: { fulfillmentStatus: "unknown_status" },
    });
    expect(invalid.success).toBe(false);
  });

  it("persists calculationSnapshot when appending a ledger entry", async () => {
    jest.spyOn(IncentiveLedger, "findOne").mockResolvedValue(null);
    const createSpy = jest
      .spyOn(IncentiveLedger, "create")
      .mockImplementation(async (docs) => docs);

    const snapshot = {
      calculationBasis: "SUBSCRIPTION_NET_REVENUE",
      schemeCode: "DEMO-SCH-SUB-MEM",
      appliedRate: 8,
      fixedAmountPaise: 0,
      tierMinPaise: 0,
      tierMaxPaise: null,
    };

    const entry = await appendOnlyWriteBoundaryService.appendLedgerEntry(
      {
        branchId,
        staffId,
        schemeId,
        entryType: "ACCRUAL",
        sourceType: "subscription_sale_commission",
        settlementEventId: new mongoose.Types.ObjectId(),
        invoiceId: new mongoose.Types.ObjectId(),
        lineItemId: new mongoose.Types.ObjectId(),
        fulfillmentStatus: "not_applicable",
        sourceRevenueInPaise: 2000000,
        attributedRevenueInPaise: 2000000,
        amountInPaise: 160000,
        calculationSnapshot: snapshot,
        idempotencyKey: "ACCRUAL:SNAPSHOT:UNIT:1",
      },
      orgId,
    );

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0][0][0].calculationSnapshot).toEqual(snapshot);
    expect(entry.calculationSnapshot).toEqual(snapshot);
  });
});
