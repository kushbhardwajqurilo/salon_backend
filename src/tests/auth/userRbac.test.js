import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { AppError } from "../../utils/errors.js";
import { Staff } from "../../models/staff/staff.model.js";
import { UserRepository } from "../../repositories/users/user.repository.js";
import { RoleRepository } from "../../repositories/roles/role.repository.js";
import { AuditLogService } from "../../services/audit/auditLog.service.js";
import { createUser, updateUser } from "../../controllers/users/user.controller.js";

// Mock the UserRepository
UserRepository.prototype.create = jest.fn();
UserRepository.prototype.findById = jest.fn();
UserRepository.prototype.updateById = jest.fn();
UserRepository.prototype.findByEmailOrPhone = jest.fn();
UserRepository.prototype.findByUsername = jest.fn();
RoleRepository.prototype.findRoleByIdAndOrg = jest.fn();
AuditLogService.prototype.createAuditLog = jest.fn().mockResolvedValue(null);
Staff.findOne = jest.fn();

describe("User Management RBAC & Delegation Protection (Phase 5)", () => {
  let req;
  let res;
  let next;
  let orgAId;
  let roleId;
  let adminRoleId;

  beforeEach(() => {
    jest.clearAllMocks();

    orgAId = new mongoose.Types.ObjectId().toString();
    roleId = new mongoose.Types.ObjectId().toString();
    adminRoleId = new mongoose.Types.ObjectId().toString();

    req = {
      organizationId: orgAId,
      user: {
        id: new mongoose.Types.ObjectId().toString(),
        role: "admin",
        permissions: ["reports.view", "users.create", "users.update"],
      },
      params: {},
      body: {},
    };

    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };

    next = jest.fn();

    RoleRepository.prototype.findRoleByIdAndOrg.mockReset();
    UserRepository.prototype.findByUsername.mockResolvedValue(null);
    Staff.findOne.mockResolvedValue(null);
  });

  describe("Role Delegation Checks", () => {
    it("should allow admin to assign a Role whose permissions are a subset of their own", async () => {
      req.body = {
        name: "New User",
        email: "subset@example.com",
        phone: "+919999988888",
        roleId,
      };

      UserRepository.prototype.findByEmailOrPhone.mockResolvedValue(null);

      RoleRepository.prototype.findRoleByIdAndOrg.mockResolvedValue({
        permissions: [{ name: "reports.view" }],
      });

      const mockSavedUser = {
        _id: new mongoose.Types.ObjectId(),
        name: "New User",
        email: "subset@example.com",
        phone: "+919999988888",
        role: roleId,
        organizationId: orgAId,
      };
      UserRepository.prototype.create.mockResolvedValue(mockSavedUser);

      await createUser(req, res, next);

      expect(res.status).toHaveBeenCalledWith(201);
    });

    it("should reject assignment if target Role contains any permission admin does not possess", async () => {
      req.body = {
        name: "New User",
        email: "superset@example.com",
        phone: "+919999988888",
        roleId,
      };

      UserRepository.prototype.findByEmailOrPhone.mockResolvedValue(null);

      // Target Role has one permission the caller does not possess.
      RoleRepository.prototype.findRoleByIdAndOrg.mockResolvedValue({
        permissions: [{ name: "reports.view" }, { name: "dashboard.view" }],
      });
      req.user.permissions = ["users.create", "reports.view"];

      await createUser(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(AppError));
      expect(next.mock.calls[0][0].statusCode).toBe(403);
      expect(next.mock.calls[0][0].message).toBe("Access denied. You cannot assign a role with permissions you do not possess.");
    });

    it("does not allow role names or organization-wide scope to bypass delegation", async () => {
      req.user.role = "owner";
      req.user.hasOrgWideAccess = true;
      req.user.permissions = ["users.create"];
      req.body = {
        name: "New User",
        email: "owner-bypass@example.com",
        phone: "+919999988887",
        roleId,
      };
      UserRepository.prototype.findByEmailOrPhone.mockResolvedValue(null);
      RoleRepository.prototype.findRoleByIdAndOrg.mockResolvedValue({
        permissions: [{ name: "reports.view" }],
      });

      await createUser(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(AppError));
      expect(next.mock.calls[0][0].statusCode).toBe(403);
    });

    it("denies delegation when the caller's effective permission list is empty", async () => {
      req.user.permissions = [];
      req.body = {
        name: "New User",
        email: "empty-permissions@example.com",
        phone: "+919999988886",
        roleId,
      };
      UserRepository.prototype.findByEmailOrPhone.mockResolvedValue(null);
      RoleRepository.prototype.findRoleByIdAndOrg.mockResolvedValue({
        permissions: [],
      });

      await createUser(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(AppError));
      expect(next.mock.calls[0][0].statusCode).toBe(403);
    });

    it("rejects a role ID that is not visible in the caller's organization", async () => {
      req.body = {
        name: "New User",
        email: "cross-tenant-role@example.com",
        phone: "+919999988885",
        roleId,
      };
      UserRepository.prototype.findByEmailOrPhone.mockResolvedValue(null);
      RoleRepository.prototype.findRoleByIdAndOrg.mockResolvedValue(null);

      await createUser(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(AppError));
      expect(next.mock.calls[0][0].statusCode).toBe(404);
    });

    it("applies delegation checks when reassigning an existing user's role", async () => {
      const targetUserId = new mongoose.Types.ObjectId().toString();
      req.params.id = targetUserId;
      req.body = { roleId };
      UserRepository.prototype.findById.mockResolvedValue({
        _id: targetUserId,
        organizationId: orgAId,
        hasOrgWideAccess: false,
        branchAccess: [],
      });
      RoleRepository.prototype.findRoleByIdAndOrg.mockResolvedValue({
        permissions: [{ name: "reports.view" }, { name: "dashboard.view" }],
      });

      await updateUser(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(AppError));
      expect(next.mock.calls[0][0].statusCode).toBe(403);
      expect(UserRepository.prototype.updateById).not.toHaveBeenCalled();
    });

    it("allows role reassignment when target permissions are a subset of the caller's", async () => {
      const targetUserId = new mongoose.Types.ObjectId().toString();
      req.params.id = targetUserId;
      req.body = { roleId };
      UserRepository.prototype.findById.mockResolvedValue({
        _id: targetUserId,
        organizationId: orgAId,
        hasOrgWideAccess: false,
        branchAccess: [],
      });
      RoleRepository.prototype.findRoleByIdAndOrg.mockResolvedValue({
        permissions: [{ name: "reports.view" }],
      });
      UserRepository.prototype.updateById.mockResolvedValue({
        _id: targetUserId,
        organizationId: orgAId,
      });

      await updateUser(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(UserRepository.prototype.updateById).toHaveBeenCalledWith(
        targetUserId,
        { role: roleId },
        orgAId,
        req.user.id,
      );
      expect(next).not.toHaveBeenCalled();
    });

    it("allows unrelated profile updates when the unchanged current role is not delegable", async () => {
      const targetUserId = new mongoose.Types.ObjectId().toString();
      req.params.id = targetUserId;
      req.body = { name: "Updated Name" };
      UserRepository.prototype.findById.mockResolvedValue({
        _id: targetUserId,
        organizationId: orgAId,
        hasOrgWideAccess: false,
        branchAccess: [],
      });
      UserRepository.prototype.updateById.mockResolvedValue({
        _id: targetUserId,
        name: "Updated Name",
        organizationId: orgAId,
      });

      await updateUser(req, res, next);

      expect(RoleRepository.prototype.findRoleByIdAndOrg).not.toHaveBeenCalled();
      expect(UserRepository.prototype.updateById).toHaveBeenCalledWith(
        targetUserId,
        { name: "Updated Name" },
        orgAId,
        req.user.id,
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects cross-organization role IDs during reassignment", async () => {
      const targetUserId = new mongoose.Types.ObjectId().toString();
      req.params.id = targetUserId;
      req.body = { roleId };
      UserRepository.prototype.findById.mockResolvedValue({
        _id: targetUserId,
        organizationId: orgAId,
        hasOrgWideAccess: false,
        branchAccess: [],
      });
      RoleRepository.prototype.findRoleByIdAndOrg.mockResolvedValue(null);

      await updateUser(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(AppError));
      expect(next.mock.calls[0][0].statusCode).toBe(404);
      expect(UserRepository.prototype.updateById).not.toHaveBeenCalled();
    });
  });

  describe("hasOrgWideAccess Modification Protection", () => {
    it("should allow modifying another User's hasOrgWideAccess", async () => {
      req.user.hasOrgWideAccess = true;
      const targetUserId = new mongoose.Types.ObjectId().toString();
      req.params.id = targetUserId;
      req.body = { hasOrgWideAccess: true };

      UserRepository.prototype.findById.mockResolvedValue({
        _id: targetUserId,
        organizationId: orgAId,
      });

      const mockUpdatedUser = {
        _id: targetUserId,
        hasOrgWideAccess: true,
      };
      UserRepository.prototype.updateById.mockResolvedValue(mockUpdatedUser);

      await updateUser(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it("should reject modifying admin's own hasOrgWideAccess", async () => {
      req.user.hasOrgWideAccess = true;
      const adminId = req.user.id;
      req.params.id = adminId; // Target is the requesting admin themselves
      req.body = { hasOrgWideAccess: true };

      UserRepository.prototype.findById.mockResolvedValue({
        _id: adminId,
        organizationId: orgAId,
      });

      await updateUser(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(AppError));
      expect(next.mock.calls[0][0].statusCode).toBe(403);
      expect(next.mock.calls[0][0].message).toBe("Self-modification of hasOrgWideAccess is prohibited.");
    });
  });
});
