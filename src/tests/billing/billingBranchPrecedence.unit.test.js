import { jest } from "@jest/globals";

const mockListInvoices = jest.fn().mockResolvedValue({
  data: [],
  meta: {},
  pagination: { page: 1, limit: 20, total: 0 },
});
const mockGetCheckoutQueue = jest.fn().mockResolvedValue({
  data: [],
  meta: {},
});

const mockBillingService = {
  listInvoices: mockListInvoices,
  getCheckoutQueue: mockGetCheckoutQueue,
};

jest.unstable_mockModule("../../services/billing/billing.service.js", () => ({
  isServiceEligibleForMembershipBenefits: jest.fn(),
  billingService: mockBillingService,
  default: mockBillingService,
}));

const { listInvoices, getCheckoutQueue } = await import(
  "../../controllers/billing/billing.controller.js"
);

function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe("Billing controller branchId precedence", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("listInvoices uses server-validated req.branchId over req.query.branchId", async () => {
    const req = {
      user: { organizationId: "org-1" },
      branchId: "branch-a",
      query: { branchId: "branch-b" },
    };
    const res = makeRes();

    await listInvoices(req, res, jest.fn());

    expect(mockListInvoices).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      "org-1",
      "branch-a"
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("getCheckoutQueue uses server-validated req.branchId over req.query.branchId", async () => {
    const req = {
      user: { organizationId: "org-1" },
      branchId: "branch-a",
      query: { branchId: "branch-b", date: "2026-12-16" },
    };
    const res = makeRes();

    await getCheckoutQueue(req, res, jest.fn());

    expect(mockGetCheckoutQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        branchId: "branch-a",
      })
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("allows req.query.branchId when req.branchId is null (org-wide user)", async () => {
    const req = {
      user: { organizationId: "org-1" },
      branchId: null,
      query: { branchId: "branch-b" },
    };
    const res = makeRes();

    await listInvoices(req, res, jest.fn());

    expect(mockListInvoices).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      "org-1",
      "branch-b"
    );
  });
});
