import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import mongoose from "mongoose";
import { AppError } from "../../utils/errors.js";
import { RoleRepository } from "../../repositories/roles/role.repository.js";
import { listAssignableRoles } from "../../controllers/users/user.controller.js";

RoleRepository.prototype.findAssignableRolesForOrganization = jest.fn();

describe("GET /users/assignable-roles controller contract", () => {
  let req;
  let res;
  let next;
  let organizationId;

  beforeEach(() => {
    jest.clearAllMocks();
    organizationId = new mongoose.Types.ObjectId();
    req = {
      organizationId,
      user: { permissions: ["users.create", "customers.view"] },
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    next = jest.fn();
  });

  it("returns only delegable tenant-role summaries without permission definitions", async () => {
    const assignableId = new mongoose.Types.ObjectId();
    const excessiveId = new mongoose.Types.ObjectId();
    const systemId = new mongoose.Types.ObjectId();
    const otherOrgId = new mongoose.Types.ObjectId();
    RoleRepository.prototype.findAssignableRolesForOrganization.mockResolvedValue({
      data: [
        {
          _id: assignableId,
          organizationId,
          isSystem: false,
          name: "front desk",
          description: "Customer-facing team",
          permissions: [{ name: "customers.view" }],
        },
        {
          _id: excessiveId,
          organizationId,
          isSystem: false,
          name: "manager",
          description: "Manager",
          permissions: [{ name: "payroll.disburse" }],
        },
        {
          _id: systemId,
          organizationId,
          isSystem: true,
          name: "system",
          permissions: [{ name: "customers.view" }],
        },
        {
          _id: otherOrgId,
          organizationId: new mongoose.Types.ObjectId(),
          isSystem: false,
          name: "other tenant",
          permissions: [{ name: "customers.view" }],
        },
      ],
    });

    await listAssignableRoles(req, res, next);

    expect(RoleRepository.prototype.findAssignableRolesForOrganization)
      .toHaveBeenCalledWith(organizationId);
    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.data).toEqual([
      {
        id: assignableId.toString(),
        name: "front desk",
        description: "Customer-facing team",
      },
    ]);
  });

  it("denies lookup when effective caller permissions are empty", async () => {
    req.user.permissions = [];

    await listAssignableRoles(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.any(AppError));
    expect(RoleRepository.prototype.findAssignableRolesForOrganization)
      .not.toHaveBeenCalled();
  });
});
