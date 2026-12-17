import { jest } from "@jest/globals";
import { billingService } from "../../services/billing/billing.service.js";
import { Invoice } from "../../models/billing/invoice.model.js";
import { Payment } from "../../models/billing/payment.model.js";
import { PERMISSION_RELATIONSHIPS } from "../../config/permissionRelationships.js";

describe("Invoice branding RBAC & snapshot preservation", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("preserves historical finalized invoice branding snapshots without live settings fallback", async () => {
    const finalizedInvoice = {
      _id: "inv-final-1",
      organizationId: "org-1",
      branchId: { _id: "branch-1", name: "Downtown" },
      status: "finalized",
      organizationSnapshot: {
        name: "Legacy Org Name",
        displayName: "Legacy Display Salon",
      },
      branchSnapshot: {
        name: "Legacy Branch Name",
      },
    };

    const populateChain = {
      populate: jest.fn().mockReturnThis(),
    };
    populateChain.populate
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockResolvedValueOnce(finalizedInvoice);

    jest.spyOn(Invoice, "findOne").mockReturnValue(populateChain);

    const paymentChain = {
      populate: jest.fn().mockReturnThis(),
      sort: jest.fn().mockResolvedValue([]),
    };
    jest.spyOn(Payment, "find").mockReturnValue(paymentChain);

    const resolveSpy = jest.spyOn(billingService, "resolveInvoiceBranding");

    const result = await billingService.getInvoiceById("inv-final-1", "org-1", "branch-1");

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(result.branding).toEqual({
      organization: finalizedInvoice.organizationSnapshot,
      branch: finalizedInvoice.branchSnapshot,
    });
  });

  it("falls back to live branding for draft and legacy invoices without snapshots", async () => {
    const draftInvoice = {
      _id: "inv-draft-1",
      organizationId: "org-1",
      branchId: { _id: "branch-1", name: "Downtown" },
      status: "draft",
    };

    const populateChain = {
      populate: jest.fn().mockReturnThis(),
    };
    populateChain.populate
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockResolvedValueOnce(draftInvoice);

    jest.spyOn(Invoice, "findOne").mockReturnValue(populateChain);

    const paymentChain = {
      populate: jest.fn().mockReturnThis(),
      sort: jest.fn().mockResolvedValue([]),
    };
    jest.spyOn(Payment, "find").mockReturnValue(paymentChain);

    const liveBranding = {
      organization: { name: "Live Org", displayName: "Live Salon Display" },
      branch: { name: "Downtown", timezone: "Asia/Kolkata" },
    };
    const resolveSpy = jest
      .spyOn(billingService, "resolveInvoiceBranding")
      .mockResolvedValue(liveBranding);

    const result = await billingService.getInvoiceById("inv-draft-1", "org-1", "branch-1");

    expect(resolveSpy).toHaveBeenCalledWith("org-1", "branch-1");
    expect(result.branding).toEqual(liveBranding);
  });

  it("enforces organization and branch isolation by scoping Invoice.findOne", async () => {
    const populateChain = {
      populate: jest.fn().mockReturnThis(),
    };
    populateChain.populate
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockReturnValueOnce(populateChain)
      .mockResolvedValueOnce(null);

    const findOneSpy = jest.spyOn(Invoice, "findOne").mockReturnValue(populateChain);

    await expect(
      billingService.getInvoiceById("inv-other-org", "org-1", "branch-1"),
    ).rejects.toThrow("Invoice not found");

    expect(findOneSpy).toHaveBeenCalledWith({
      _id: "inv-other-org",
      organizationId: "org-1",
      isDeleted: false,
      branchId: "branch-1",
    });
  });

  it("documents billing.view supporting_lookup for invoice branding without settings.view", () => {
    const rels = PERMISSION_RELATIONSHIPS["billing.view"] || [];
    const brandingRel = rels.find(
      (r) => r.category === "supporting_lookup" && r.anyOf.includes("billing.view"),
    );

    expect(brandingRel).toBeDefined();
    expect(brandingRel.formalClassification).toBe("informational");
    expect(brandingRel.reason).toContain("without requiring settings.view or organizations.view");
  });
});
