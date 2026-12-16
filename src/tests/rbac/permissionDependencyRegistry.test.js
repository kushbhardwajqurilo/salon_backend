import { jest } from "@jest/globals";
import {
  validateDependencyRegistry,
  resolvePermissionDependencies,
  resolveCondition,
} from "../../config/permissions.js";
import {
  validateRelationshipRegistry,
  resolvePermissionRelationships,
  getFullRelationshipCatalog,
} from "../../config/permissionRelationships.js";
import { PermissionService } from "../../services/permissions/permission.service.js";

describe("Permission Dependency Registry (Phase 1)", () => {
  it("passes registry integrity checks (no unknown keys, duplicates, self-deps, invalid conditions, or cycles)", () => {
    const errors = validateDependencyRegistry();
    expect(errors).toEqual([]);
  });

  it("keeps roles.update -> roles.view as advisory, not mandatory", () => {
    const deps = resolvePermissionDependencies("roles.update");
    expect(deps.mandatory).toEqual([]);
    expect(deps.advisory).toHaveLength(1);
    expect(deps.advisory[0].anyOf[0].key).toBe("roles.view");
  });

  it("models finance.create and finance.edit OR-groups as a single anyOf conditional edge", () => {
    for (const perm of ["finance.create", "finance.edit"]) {
      const deps = resolvePermissionDependencies(perm);
      expect(deps.mandatory).toEqual([]);
      expect(deps.conditional).toHaveLength(1);
      expect(deps.conditional[0].anyOf.map((d) => d.key)).toEqual([
        "finance.view",
        "finance.cash_register.view",
      ]);
      expect(deps.conditional[0].conditionActive).toBe(true);
    }
  });

  it("safely returns unresolved state for unknown conditionId", () => {
    expect(resolveCondition("nonexistent_condition")).toEqual({
      active: null,
      source: "unresolved",
    });
  });

  it("enriches PermissionService.listPermissions with additive dependencies while preserving fields and pagination", async () => {
    const service = new PermissionService();
    service.permissionRepo = {
      listPermissions: jest.fn().mockResolvedValue({
        data: [
          {
            _id: "perm-1",
            name: "finance.create",
            module: "Finance",
            action: "Create",
          },
        ],
        meta: { total: 1, page: 1, limit: 50, totalPages: 1 },
      }),
    };

    const result = await service.listPermissions({ page: 1 }, { organizationId: "org-1" });
    expect(result.meta).toEqual({ total: 1, page: 1, limit: 50, totalPages: 1 });
    expect(result.data[0]._id).toBe("perm-1");
    expect(result.data[0].name).toBe("finance.create");
    expect(result.data[0].isCanonical).toBe(true);
    expect(result.data[0].dependencies.conditional[0].anyOf).toEqual([
      { key: "finance.view", name: "Finance: View" },
      { key: "finance.cash_register.view", name: "Finance: View Cash Register" },
    ]);
  });

  it("marks DB-only permissions with isCanonical: false and empty dependencies", async () => {
    const service = new PermissionService();
    service.permissionRepo = {
      listPermissions: jest.fn().mockResolvedValue({
        data: [{ _id: "perm-custom", name: "custom.legacy.action", module: "Custom", action: "Action" }],
        meta: { total: 1, page: 1, limit: 50, totalPages: 1 },
      }),
    };

    const result = await service.listPermissions({ page: 1 });
    expect(result.data[0].isCanonical).toBe(false);
    expect(result.data[0].dependencies).toEqual({
      mandatory: [],
      conditional: [],
      advisory: [],
    });
    expect(result.data[0].relationships).toEqual([]);
  });

  it("passes relationship catalog integrity checks across all 121 canonical permissions", async () => {
    expect(validateRelationshipRegistry()).toEqual([]);

    const service = new PermissionService();
    const catalog = await service.getRelationshipCatalog({ organizationId: "org-1" });
    expect(Object.keys(catalog.permissionsIndex)).toHaveLength(121);

    const apptViewRels = resolvePermissionRelationships("appointments.view");
    expect(apptViewRels.map((r) => r.anyOf[0].key)).toEqual(
      expect.arrayContaining(["appointments.create", "appointments.edit", "settings.view"]),
    );

    const apptCreateRels = resolvePermissionRelationships("appointments.create");
    expect(apptCreateRels.map((r) => r.anyOf[0].key)).toEqual(
      expect.arrayContaining([
        "appointments.view",
        "employees.leaves.view",
        "customers.view",
        "services.view",
        "employees.view",
        "settings.view",
        "subscriptions.view",
        "memberships.view",
      ]),
    );

    const checkoutRels = resolvePermissionRelationships("billing.checkout");
    expect(checkoutRels.some((r) => r.anyOf.some((a) => a.key === "coupons.apply") && r.formalClassification === "conditional")).toBe(true);
    expect(checkoutRels.some((r) => r.anyOf.some((a) => a.key === "payments.receive") && r.formalClassification === "advisory")).toBe(true);
    expect(checkoutRels.some((r) => r.anyOf.some((a) => a.key === "customers.view") && r.category === "supporting_lookup")).toBe(true);

    const campaignViewRels = resolvePermissionRelationships("campaigns.view");
    expect(
      campaignViewRels.some(
        (r) => r.anyOf.some((a) => a.key === "finance.view") && r.status === "pending_product_decision",
      ),
    ).toBe(true);

    // Verified refinements from source inspection
    const custViewRels = resolvePermissionRelationships("customers.view");
    expect(custViewRels.some((r) => r.anyOf.some((a) => a.key === "loyalty.view") && r.category === "cross_module_workflow")).toBe(true);

    const empViewRels = resolvePermissionRelationships("employees.view");
    expect(empViewRels.some((r) => r.anyOf.some((a) => a.key === "attendance.view") && r.category === "cross_module_workflow")).toBe(true);
    expect(empViewRels.some((r) => r.anyOf.some((a) => a.key === "incentives.view.all") && r.semantics === "OR")).toBe(true);

    const financeViewRels = resolvePermissionRelationships("finance.view");
    expect(financeViewRels.some((r) => r.anyOf.some((a) => a.key === "finance.audit.view"))).toBe(true);
    expect(financeViewRels.some((r) => r.anyOf.some((a) => a.key === "logs.view") && r.category === "or_alternative")).toBe(false);
  });

  it("handles unknown noncanonical keys safely and produces deterministic tenant-free catalog output", async () => {
    expect(resolvePermissionRelationships("unknown.noncanonical.perm")).toEqual([]);
    const service = new PermissionService();
    const first = await service.getRelationshipCatalog({ organizationId: "org-1" });
    const second = await service.getRelationshipCatalog({ organizationId: "org-1" });
    expect(first).toEqual(second);
    expect(JSON.stringify(first)).not.toContain("org-1");
  });
});
