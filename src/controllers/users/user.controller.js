import mongoose from "mongoose";
import crypto from "node:crypto";
import { UserRepository } from "../../repositories/users/user.repository.js";
import { RoleRepository } from "../../repositories/roles/role.repository.js";
import { UserService } from "../../services/users/user.service.js";
import { Role } from "../../models/roles/role.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { sendResponse } from "../../utils/response.js";
import { asyncHandler, AppError } from "../../utils/errors.js";
import { toUserResponseDTO } from "../../utils/userResponse.js";
import { normalizeUsername } from "../../utils/userIdentity.js";
import { emailQueue } from "../../queues/client.js";
import { logger } from "../../utils/logger.js";

import { assertCanManageBranches } from "../../utils/branchAuthorization.js";
import {
  assertCanDelegateRole,
  canDelegateRole,
} from "../../utils/roleDelegation.js";
import { validateUserUpdate } from "../../utils/userValidation.js";
import { AuditLogService, extractAuditContext } from "../../services/audit/auditLog.service.js";
import { AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";

const userRepo = new UserRepository();
const roleRepo = new RoleRepository();
const userService = new UserService();
const auditLogService = new AuditLogService();

export const listUsers = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const { page, limit, sort, search } = req.query;

  const options = {
    page,
    limit,
    sort,
    search,
    searchFields: ["name", "username", "email", "phone"],
  };

  const result = await userRepo.find({}, options, organizationId, ["role"]);
  const serializedUsers = result.data.map((user) => toUserResponseDTO(user));

  return sendResponse(
    res,
    200,
    "Users listed successfully",
    serializedUsers,
    result.meta,
  );
});

export const getUserById = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const user = await userRepo.findById(req.params.id, organizationId, ["role"]);

  if (!user) {
    throw new AppError("User not found", 404);
  }

  return sendResponse(
    res,
    200,
    "User retrieved successfully",
    toUserResponseDTO(user),
  );
});

export const listAssignableRoles = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const callerPermissions = req.user?.permissions;

  if (!organizationId) {
    throw new AppError("Organization scope context missing", 400);
  }
  if (!Array.isArray(callerPermissions) || callerPermissions.length === 0) {
    throw new AppError("Access denied. You cannot delegate roles.", 403);
  }

  const result =
    await roleRepo.findAssignableRolesForOrganization(organizationId);
  const roles = result.data
    .filter(
      (role) =>
        role.organizationId?.toString() === organizationId.toString() &&
        role.isSystem !== true &&
        canDelegateRole(callerPermissions, role.permissions),
    )
    .map((role) => ({
      id: role._id.toString(),
      name: role.name,
      description: role.description || "",
    }));

  return sendResponse(res, 200, "Assignable roles listed successfully", roles);
});

export const createUser = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const {
    name,
    username,
    email,
    phone,
    roleId,
    branchAccess = [],
    hasOrgWideAccess = false,
  } = req.body;
  const normalizedUsername = normalizeUsername(username || name);

  if (!normalizedUsername) {
    throw new AppError("Username is required", 400);
  }

  // 0. Prevent privilege escalation
  if (hasOrgWideAccess === true && !req.user.hasOrgWideAccess) {
    throw new AppError(
      "Access denied. You cannot grant organization-wide access.",
      403,
    );
  }

  // 1. Verify identity uniqueness
  const existingUser = await userRepo.findByEmailOrPhone(email, phone);
  if (existingUser) {
    throw new AppError("Email or phone number already registered", 400);
  }

  const existingUsername = await userRepo.findByUsername(
    normalizedUsername,
    organizationId,
  );
  if (existingUsername) {
    throw new AppError(
      "Username already exists. Please choose another username.",
      400,
    );
  }

  // 2. Validate caller's branch management authority & resolve branch names
  let formattedBranchAccess = [];
  if (branchAccess.length > 0) {
    const branchIds = branchAccess.map((b) => b.branchId);
    await assertCanManageBranches(req.user, branchIds, organizationId);

    const dbBranches = await Branch.find({
      _id: { $in: branchIds },
      organizationId,
    });
    if (dbBranches.length !== branchIds.length) {
      throw new AppError(
        "Invalid branch reference(s) for organization context",
        400,
      );
    }
    const branchMap = new Map(
      dbBranches.map((b) => [b._id.toString(), b.name]),
    );
    formattedBranchAccess = branchAccess.map((b) => ({
      branchId: b.branchId,
      branchName: b.branchName || branchMap.get(b.branchId.toString()) || "",
      isActive: b.isActive !== undefined ? b.isActive : true,
    }));
  }

  // 3. Role existence & tenant ownership verification
  const role = await roleRepo.findRoleByIdAndOrg(roleId, organizationId);
  if (!role) {
    throw new AppError("Role not found", 404);
  }

  // Role permission delegation is independent of branch/org-wide scope.
  assertCanDelegateRole(req.user, role);

  // 5. Generate temporary password
  const tempPassword = crypto.randomBytes(8).toString("hex");

  // 6. Create user
  const user = await userRepo.create({
    name,
    username: normalizedUsername,
    email,
    phone,
    password: tempPassword, // will be hashed automatically by userSchema.pre("save")
    role: roleId,
    organizationId,
    branchAccess: formattedBranchAccess,
    hasOrgWideAccess,
    isFirstLogin: true,
    isVerified: false,
    status: "active",
  });

  // 7. Production-grade Credential Delivery: Dispatch welcome credentials via background queues
  try {
    await emailQueue.add("sendWelcomeCredentialsEmail", {
      email: user.email,
      name: user.name,
      username: user.username,
      tempPassword,
      phone: user.phone,
    });

    logger.info(
      `[SECURITY] WELCOME_CREDENTIALS_QUEUED for user ${user._id} (${user.email})`,
    );
  } catch (queueErr) {
    logger.warn(
      `[QUEUE_WARNING] Failed to queue welcome credentials for user ${user._id}: ${queueErr.message}`,
    );
  }

  await auditLogService.createAuditLog(
    {
      action: AUDIT_ACTIONS.USER_CREATED,
      entityType: "User",
      entityId: user._id,
      description: `User '${user.email || user.username}' created with role '${user.role}'`,
      ...extractAuditContext(req),
      metadata: { role: user.role, email: user.email, username: user.username },
    },
    req.organizationId || user.organizationId,
    req.user?.userId || req.user?.id
  );

  return sendResponse(
    res,
    201,
    "User created successfully. Welcome credentials dispatched.",
    toUserResponseDTO(user),
  );
});

const assertCanManageTargetUser = async (actor, targetUser, organizationId) => {
  if (actor?.role === "owner") return;

  if (!actor?.hasOrgWideAccess) {
    if (targetUser.hasOrgWideAccess) {
      throw new AppError(
        "Access denied. Cannot modify a user with organization-wide access.",
        403,
      );
    }

    const actorBranchIds = new Set(
      (actor?.branchAccess || []).map((b) =>
        (b.branchId?._id || b.branchId || b).toString(),
      ),
    );
    const targetBranchIds = (targetUser.branchAccess || []).map((b) =>
      (b.branchId?._id || b.branchId || b).toString(),
    );

    if (targetBranchIds.some((id) => !actorBranchIds.has(id))) {
      throw new AppError(
        "Access denied. You do not have branch authority over this user.",
        403,
      );
    }
  }

  const existingRoleId = targetUser.role?._id || targetUser.role;
  if (existingRoleId) {
    const existingRole = await roleRepo.findRoleByIdAndOrg(
      existingRoleId,
      organizationId,
    );
    if (existingRole) {
      assertCanDelegateRole(actor, existingRole);
    }
  }
};

export const updateUser = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const {
    name,
    username,
    email,
    phone,
    roleId,
    branchAccess,
    hasOrgWideAccess,
  } = req.body;

  // Check if user exists
  const existingUser = await userRepo.findById(req.params.id, organizationId);
  if (!existingUser) {
    throw new AppError("User not found", 404);
  }

  await assertCanManageTargetUser(req.user, existingUser, organizationId);

  // Validate user update for privilege escalation and branch authorization
  await validateUserUpdate(req.user, existingUser, req.body);

  // Self-modification of hasOrgWideAccess protection
  if (hasOrgWideAccess !== undefined) {
    if (req.params.id === req.user.id.toString()) {
      throw new AppError(
        "Self-modification of hasOrgWideAccess is prohibited.",
        403,
      );
    }
  }

  const updateData = {};

  // Email update with uniqueness check
  if (email !== undefined) {
    const normalizedEmail = email.toLowerCase().trim();
    const existingWithEmail = await userRepo.findByEmail(
      normalizedEmail,
      organizationId,
    );
    if (
      existingWithEmail &&
      existingWithEmail._id.toString() !== req.params.id.toString()
    ) {
      throw new AppError("Email is already in use by another account.", 400);
    }
    updateData.email = normalizedEmail;
  }

  // Role update with tenant-scoped validation and delegation guard
  if (roleId !== undefined) {
    const role = await roleRepo.findRoleByIdAndOrg(roleId, organizationId);
    if (!role) {
      throw new AppError("Role not found", 404);
    }

    // Role permission delegation is independent of branch/org-wide scope.
    assertCanDelegateRole(req.user, role);
    updateData.role = roleId;
  }

  // Cross-tenant branch references protection and branchName resolution
  if (branchAccess !== undefined) {
    if (branchAccess.length > 0) {
      const branchIds = branchAccess.map((b) => b.branchId);
      await assertCanManageBranches(req.user, branchIds, organizationId);
      const dbBranches = await mongoose.model("Branch").find({
        _id: { $in: branchIds },
        organizationId,
      });
      if (dbBranches.length !== branchIds.length) {
        throw new AppError(
          "Invalid branch reference(s) for organization context",
          400,
        );
      }
      const branchMap = new Map(
        dbBranches.map((b) => [b._id.toString(), b.name]),
      );
      updateData.branchAccess = branchAccess.map((b) => ({
        branchId: b.branchId,
        branchName: b.branchName || branchMap.get(b.branchId.toString()) || "",
        isActive: b.isActive !== undefined ? b.isActive : true,
      }));
    } else {
      updateData.branchAccess = [];
    }
  }

  if (name !== undefined) updateData.name = name;
  if (username !== undefined) {
    const normalized = normalizeUsername(username);
    if (!normalized) {
      throw new AppError("Username is required", 400);
    }
    const duplicateUsername = await userRepo.findByUsername(
      normalized,
      organizationId,
    );
    if (
      duplicateUsername &&
      duplicateUsername._id.toString() !== req.params.id.toString()
    ) {
      throw new AppError(
        "Username already exists. Please choose another username.",
        400,
      );
    }
    updateData.username = normalized;
  }
  if (phone !== undefined) updateData.phone = phone;
  if (hasOrgWideAccess !== undefined)
    updateData.hasOrgWideAccess = hasOrgWideAccess;

  const updatedUser = await userRepo.updateById(
    req.params.id,
    updateData,
    organizationId,
    req.user.id,
  );
  await auditLogService.createAuditLog(
    {
      action: AUDIT_ACTIONS.USER_UPDATED,
      entityType: "User",
      entityId: updatedUser._id,
      description: `User '${updatedUser.email || updatedUser.username}' updated`,
      ...extractAuditContext(req),
      metadata: { updatedFields: Object.keys(updateData) },
    },
    organizationId,
    req.user?.userId || req.user?.id
  );
  return sendResponse(
    res,
    200,
    "User updated successfully",
    toUserResponseDTO(updatedUser),
  );
});

export const updateUserStatus = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const { status } = req.body;

  const existingUser = await userRepo.findById(req.params.id, organizationId);
  if (!existingUser) {
    throw new AppError("User not found", 404);
  }
  await assertCanManageTargetUser(req.user, existingUser, organizationId);

  const updatedUser = await userService.updateUserStatus(
    req.params.id,
    status,
    organizationId,
    req.user.id,
  );

  await auditLogService.createAuditLog(
    {
      action: status === "active" ? AUDIT_ACTIONS.USER_ACTIVATED : AUDIT_ACTIONS.USER_DEACTIVATED,
      entityType: "User",
      entityId: updatedUser._id,
      description: `User status updated to '${status}'`,
      ...extractAuditContext(req),
      metadata: { after: { status } },
    },
    organizationId,
    req.user?.userId || req.user?.id
  );

  return sendResponse(
    res,
    200,
    `User status updated to ${status} successfully`,
    toUserResponseDTO(updatedUser),
  );
});
