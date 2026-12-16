import { jest } from "@jest/globals";
import { redis } from "../../utils/redis.js";
import { invalidateRoleCache, RoleService } from "../../services/roles/role.service.js";

describe("R12 — Role Cache Invalidation Error Handling & Retry", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("succeeds on normal cache invalidation", async () => {
    const delSpy = jest.spyOn(redis, "del").mockResolvedValue(1);
    await expect(invalidateRoleCache("org-1", "Manager")).resolves.toBeUndefined();
    expect(delSpy).toHaveBeenCalledWith("rbac:org:org-1:role:manager:permissions");
    expect(delSpy).toHaveBeenCalledWith("rbac:role:manager:permissions");
  });

  it("recovers via retry when a transient Redis failure occurs", async () => {
    const delSpy = jest
      .spyOn(redis, "del")
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValue(1);

    await expect(invalidateRoleCache("org-1", "Manager")).resolves.toBeUndefined();
    expect(delSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("throws 503 CACHE_INVALIDATION_FAILED with databaseUpdated: true when invalidation fails persistently", async () => {
    jest.spyOn(redis, "del").mockRejectedValue(new Error("Redis down"));

    await expect(invalidateRoleCache("org-1", "Manager", { maxRetries: 1 })).rejects.toMatchObject({
      statusCode: 503,
      code: "CACHE_INVALIDATION_FAILED",
      details: {
        cacheKey: "rbac:org:org-1:role:manager:permissions",
        databaseUpdated: true,
      },
    });
  });

  it("propagates 503 CACHE_INVALIDATION_FAILED from RoleService.assignPermissionsToRole after DB save", async () => {
    const service = new RoleService();
    const saveMock = jest.fn().mockResolvedValue(true);
    service.roleRepo = {
      findRoleByIdAndOrg: jest.fn().mockResolvedValue({
        _id: "role-1",
        name: "cashier",
        isSystem: false,
        organizationId: "org-1",
        save: saveMock,
      }),
    };
    service.permissionRepo = {
      findManyByNames: jest.fn().mockResolvedValue([{ _id: "p1", name: "customers.view" }]),
    };
    jest.spyOn(redis, "del").mockRejectedValue(new Error("Redis down"));

    await expect(
      service.assignPermissionsToRole("role-1", ["customers.view"], "org-1", "user-1"),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "CACHE_INVALIDATION_FAILED",
      details: { databaseUpdated: true },
    });
    expect(saveMock).toHaveBeenCalledTimes(1);
  });
});
