import { jest } from "@jest/globals";
import {
  validateDependencyRegistry,
  resolvePermissionDependencies,
  resolveCondition,
} from "../../config/permissions.js";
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
  });
});
