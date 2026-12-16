import { jest } from "@jest/globals";
import { validatePermissionSetDependencies } from "../../config/permissions.js";
import { RoleService } from "../../services/roles/role.service.js";
import { getAppointmentBookingLookup } from "../../controllers/appointments/appointmentBookingLookup.controller.js";
import { redis } from "../../utils/redis.js";

describe("Permission Dependency Validation (Phase 2)", () => {
  it("accepts finance.create when either finance.view OR finance.cash_register.view is present", () => {
    expect(validatePermissionSetDependencies(["finance.create", "finance.view"])).toEqual([]);
    expect(validatePermissionSetDependencies(["finance.create", "finance.cash_register.view"])).toEqual([]);
  });

  it("reports missing anyOf prerequisites when neither alternative is present", () => {
    const missing = validatePermissionSetDependencies(["finance.create"]);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({
      parentKey: "finance.create",
      anyOf: ["finance.view", "finance.cash_register.view"],
      type: "conditional",
      conditionId: "cash_register_operations",
    });
  });

  it("allows roles.update without roles.view (advisory, not mandatory)", () => {
    expect(validatePermissionSetDependencies(["roles.update"])).toEqual([]);
  });

  it("rejects RoleService.assignPermissionsToRole with 422 MISSING_REQUIRED_PERMISSIONS without saving", async () => {
    const service = new RoleService();
    const saveMock = jest.fn();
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
      findManyByNames: jest.fn().mockResolvedValue([{ _id: "p1", name: "finance.create" }]),
    };

    const redisDelSpy = jest.spyOn(redis, "del");

    await expect(
      service.assignPermissionsToRole("role-1", ["finance.create"], "org-1", "user-1")
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "MISSING_REQUIRED_PERMISSIONS",
    });
    expect(saveMock).not.toHaveBeenCalled();
    expect(redisDelSpy).not.toHaveBeenCalled();
    redisDelSpy.mockRestore();
  });

  it("allows advisory relationships, valid conditional pairs, and legacy roles unaffected until saved", async () => {
    expect(validatePermissionSetDependencies(["roles.update"], { organizationId: "org-1" })).toEqual([]);
    expect(
      validatePermissionSetDependencies(["appointments.update_status", "subscriptions.redeem"], {
        organizationId: "org-1",
      })
    ).toEqual([]);
    const missingConditional = validatePermissionSetDependencies(["appointments.update_status"], {
      organizationId: "org-1",
    });
    expect(missingConditional).toHaveLength(1);
    expect(missingConditional[0]).toMatchObject({
      parentKey: "appointments.update_status",
      anyOf: ["subscriptions.redeem"],
      type: "conditional",
      conditionId: "subscription_completion_workflow",
    });
  });

  it("denies appointments.assign_staff from accessing non-staff booking lookups (403)", async () => {
    const req = {
      params: { kind: "customers" },
      query: {},
      user: { permissions: ["appointments.assign_staff"] },
      organizationId: "org-1",
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await getAppointmentBookingLookup(req, res, next);
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 })
    );
  });
});
