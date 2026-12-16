import { jest } from "@jest/globals";
import { Role } from "../../models/roles/role.model.js";
import { Permission } from "../../models/permissions/permission.model.js";
import { redis } from "../../utils/redis.js";
import { syncPermissionsLogic } from "../../scripts/syncPermissions.js";

describe("syncPermissionsLogic — R8 system vs custom manager role isolation", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("queries only system-managed manager roles (isSystem: true or organizationId: null) and preserves custom org manager roles", async () => {
    const sysSave = jest.fn().mockResolvedValue(true);
    const systemManagerRole = {
      _id: "sys-mgr",
      name: "manager",
      isSystem: true,
      organizationId: null,
      permissions: [],
      save: sysSave,
    };

    const roleFindSpy = jest.spyOn(Role, "find").mockResolvedValue([systemManagerRole]);
    jest.spyOn(Role, "findOne").mockResolvedValue(null);
    jest.spyOn(Role, "updateOne").mockResolvedValue({ modifiedCount: 1 });
    jest.spyOn(Role, "create").mockResolvedValue({
      _id: "owner-1",
      name: "owner",
      permissions: [],
    });
    jest.spyOn(Permission, "findOne").mockResolvedValue(null);
    jest.spyOn(Permission, "create").mockResolvedValue({ _id: "perm-1" });
    jest.spyOn(Permission, "find").mockResolvedValue([{ _id: "perm-1", name: "customers.view" }]);
    jest.spyOn(redis, "del").mockResolvedValue(1);

    await syncPermissionsLogic();

    expect(roleFindSpy).toHaveBeenCalledWith({
      name: "manager",
      $or: [{ isSystem: true }, { organizationId: null }],
    });
    expect(sysSave).toHaveBeenCalledTimes(1);
    expect(systemManagerRole.permissions).toEqual(["perm-1"]);

    // Idempotent second run
    await syncPermissionsLogic();
    expect(sysSave).toHaveBeenCalledTimes(2);
    expect(systemManagerRole.permissions).toEqual(["perm-1"]);
  });
});
