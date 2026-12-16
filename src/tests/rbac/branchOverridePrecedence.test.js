import { describe, expect, it, jest } from "@jest/globals";
import { listBranchStock, recordManualConsumption } from "../../controllers/inventory/inventory.controller.js";
import { inventoryService } from "../../services/inventory/inventory.service.js";
import { createPurchaseOrder, listPurchaseOrders } from "../../controllers/procurement/procurement.controller.js";
import { procurementService } from "../../services/procurement/procurement.service.js";
import { createStaff } from "../../controllers/staff/staff.controller.js";
import { StaffService } from "../../services/staff/staff.service.js";
import { AuditLogService } from "../../services/audit/auditLog.service.js";

describe("Branch-Scope Precedence Regression (req.branchId over body/query)", () => {
  const validBranch = "branch-valid-1";
  const spoofedBranch = "branch-spoofed-2";
  const orgId = "org-1";
  const userId = "user-1";

  it("Inventory: listBranchStock & recordManualConsumption use req.branchId over query/body", async () => {
    const listSpy = jest.spyOn(inventoryService, "listBranchStock").mockResolvedValue({ balances: [], pagination: {} });
    const consumeSpy = jest.spyOn(inventoryService, "recordManualConsumption").mockResolvedValue({});

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await listBranchStock(
      { user: { organizationId: orgId, id: userId }, branchId: validBranch, query: { branchId: spoofedBranch } },
      res,
      next
    );
    expect(listSpy).toHaveBeenCalledWith(orgId, validBranch, expect.any(Object));

    await recordManualConsumption(
      { user: { organizationId: orgId, id: userId }, branchId: validBranch, body: { branchId: spoofedBranch }, headers: {} },
      res,
      next
    );
    expect(consumeSpy).toHaveBeenCalledWith(expect.objectContaining({ branchId: validBranch }), orgId, userId);
  });

  it("Procurement: createPurchaseOrder & listPurchaseOrders use req.branchId over body/query", async () => {
    const createSpy = jest.spyOn(procurementService, "createPurchaseOrder").mockResolvedValue({ _id: "po-1" });
    const listSpy = jest.spyOn(procurementService, "listPurchaseOrders").mockResolvedValue({ orders: [], pagination: {} });

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await createPurchaseOrder(
      { user: { organizationId: orgId, id: userId }, branchId: validBranch, body: { branchId: spoofedBranch } },
      res,
      next
    );
    expect(createSpy).toHaveBeenCalledWith(expect.any(Object), orgId, validBranch, userId);

    await listPurchaseOrders(
      { user: { organizationId: orgId, id: userId }, branchId: validBranch, query: { branchId: spoofedBranch } },
      res,
      next
    );
    expect(listSpy).toHaveBeenCalledWith(expect.objectContaining({ organizationId: orgId, branchId: validBranch }), expect.any(Object));
  });

  it("Staff: createStaff uses req.branchId over body and x-branch-id header", async () => {
    const createSpy = jest.spyOn(StaffService.prototype, "createStaff").mockResolvedValue({ _id: "staff-1", name: "Alice" });
    jest.spyOn(AuditLogService.prototype, "createAuditLog").mockResolvedValue({});

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    createStaff(
      {
        organizationId: orgId,
        user: { id: userId },
        branchId: validBranch,
        body: { name: "Alice", branchId: spoofedBranch },
        headers: { "x-branch-id": spoofedBranch },
      },
      res,
      jest.fn()
    );
    await new Promise((r) => setImmediate(r));
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ branchId: validBranch }), orgId, userId);
  });
});
