import mongoose from "mongoose";
import { runInTransaction } from "../../utils/transaction.js";
import { StaffRepository } from "../../repositories/staff/staff.repository.js";
import { StaffBranchRepository } from "../../repositories/staff/staffBranch.repository.js";
import { StaffServiceRepository } from "../../repositories/staff/staffService.repository.js";
import { UserRepository } from "../../repositories/users/user.repository.js";
import { AuditLogService } from "../audit/auditLog.service.js";
import { Sequence } from "../../models/sequence/sequence.model.js";
import { AppError } from "../../utils/errors.js";
import { normalizeUsername } from "../../utils/userIdentity.js";
import { assertStaffBranchSubsetOfUserAccess } from "../../utils/branchAuthorization.js";
import { deleteFromCloudinary, commitAsset, confirmAsset } from "../cloudinary.service.js";
import { createOutboxEvent } from "../notifications/outbox.service.js";
import { User } from "../../models/users/user.model.js";
import {
  isServiceProviderContext,
  filterStaffByContext,
  loadStaffUserRoleMap,
  resolveStaffIsServiceProvider,
} from "../../utils/staffContext.js";

export class StaffService {
  constructor() {
    this.staffRepo = new StaffRepository();
    this.staffBranchRepo = new StaffBranchRepository();
    this.staffServiceRepo = new StaffServiceRepository();
    this.userRepo = new UserRepository();
    this.auditLogService = new AuditLogService();
  }

  async runTransaction(operation) {
    return await runInTransaction(operation, { requireTransaction: true });
  }

  async createStaff(data, organizationId, actorId) {
    let retries = 3;
    while (retries > 0) {
      try {
        return await this.runTransaction(async (session) => {
          // Validate uniqueness of phone and email
          const existingEmail = await this.staffRepo.findByEmail(
            data.email,
            organizationId,
          );
          if (existingEmail) {
            throw new AppError(
              "Duplicate email address. Please use another value!",
              400,
            );
          }

          const existingPhone = await this.staffRepo.findByPhone(
            data.phone,
            organizationId,
          );
          if (existingPhone) {
            throw new AppError(
              "Duplicate phone number. Please use another value!",
              400,
            );
          }

          // Atomic sequence increment
          const seqDoc = await Sequence.findOneAndUpdate(
            { key: `staffCode:${organizationId}` },
            { $inc: { seq: 1 } },
            { returnDocument: 'after', upsert: true, session },
          );

          const staffCode = `STF-${String(seqDoc.seq).padStart(4, "0")}`;

          // If userId is provided during staff creation, validate & resolve user link
          let resolvedUserId = null;
          let resolvedUserRoleName = null;
          if (
            data.userId &&
            (typeof data.userId === "string"
              ? data.userId.trim().length > 0
              : true)
          ) {
            const rawUserId = data.userId;
            let user;
            const isObjectIdLike =
              rawUserId instanceof mongoose.Types.ObjectId ||
              (typeof rawUserId === "string" &&
                mongoose.Types.ObjectId.isValid(rawUserId));

            if (isObjectIdLike) {
              user = await this.userRepo.findById(
                rawUserId,
                organizationId,
                [],
                null,
                session,
              );
            } else if (typeof rawUserId === "string") {
              const normalizedUsername = normalizeUsername(rawUserId);
              if (
                normalizedUsername &&
                typeof this.userRepo.findOne === "function"
              ) {
                user = await this.userRepo.findOne(
                  { username: normalizedUsername },
                  organizationId,
                  [],
                  null,
                  session,
                );
              }
            }

            if (!user) {
              throw new AppError("User not found", 404);
            }

            if (user.status !== "active") {
              throw new AppError(
                `User is ${user.status} and cannot be linked`,
                400,
              );
            }

            if (user.organizationId.toString() !== organizationId.toString()) {
              throw new AppError(
                "Cross-organization linkage is prohibited",
                400,
              );
            }

            const existingLinkedStaff = await this.staffRepo.findOne(
              { userId: user._id, isDeleted: false },
              organizationId,
              [],
              null,
              session,
            );

            if (existingLinkedStaff) {
              throw new AppError(
                "User is already linked to another active Staff",
                400,
              );
            }

            if (data.branchId) {
              await assertStaffBranchSubsetOfUserAccess(
                user,
                null,
                organizationId,
                data.branchId,
              );
            }

            resolvedUserId = user._id;
            if (user.role?.name) {
              resolvedUserRoleName = String(user.role.name).toLowerCase();
            } else if (user.role && mongoose.connection.readyState !== 0) {
              const roleDoc = await mongoose
                .model("Role")
                .findById(user.role)
                .select("name")
                .lean()
                .catch(() => null);
              if (roleDoc?.name) {
                resolvedUserRoleName = String(roleDoc.name).toLowerCase();
              }
            }
          }

          const effectiveIsServiceProvider =
            typeof data.isServiceProvider === "boolean"
              ? data.isServiceProvider
              : resolveStaffIsServiceProvider(
                  { designation: data.designation },
                  resolvedUserRoleName,
                );

          const staffPayload = {
            ...data,
            staffCode,
            isServiceProvider: effectiveIsServiceProvider,
          };
          if (resolvedUserId) {
            staffPayload.userId = resolvedUserId;
          } else {
            delete staffPayload.userId;
          }

          // Create staff record
          const staff = await this.staffRepo.create(
            staffPayload,
            organizationId,
            actorId,
            session,
          );

          // If branchId is provided (e.g. from active branch header/body), assign staff to that branch
          if (data.branchId) {
            const branch = await mongoose
              .model("Branch")
              .findOne({ _id: data.branchId, organizationId, isActive: true });
            if (!branch) {
              throw new AppError("Branch not found", 404);
            }

            await this.staffBranchRepo.create(
              {
                staffId: staff._id,
                branchId: data.branchId,
                isPrimary: true,
                isActive: true,
              },
              organizationId,
              actorId,
              session,
            );
          }

          // Automatically assign active organization services only for service providers / stylists
          let activeServices = [];
          if (effectiveIsServiceProvider) {
            activeServices = await mongoose
              .model("Service")
              .find({ organizationId, status: "active", isDeleted: false })
              .select("_id")
              .session(session);

            if (activeServices.length > 0) {
              const staffServiceDocs = activeServices.map((srv) => ({
                staffId: staff._id,
                serviceId: srv._id,
                organizationId,
                isActive: true,
                createdBy: actorId,
                updatedBy: actorId,
              }));

              await mongoose
                .model("StaffService")
                .insertMany(staffServiceDocs, { session });
            }
          }

          // Log audit
          await this.auditLogService.createAuditLog(
            {
              entityType: "Staff",
              entityId: staff._id,
              action: "STAFF_CREATED",
              description: `Staff member created with code ${staffCode}`,
              metadata: {
                staffCode,
                branchId: data.branchId || null,
                assignedServicesCount: activeServices.length,
              },
              branchId: data.branchId || new mongoose.Types.ObjectId(), // Default fallback if no branch header
              actorId,
            },
            organizationId,
            actorId,
            session,
          );
          if (staff.userId) {
            try {
              const staffName =
                [staff.firstName, staff.lastName].filter(Boolean).join(" ").trim() ||
                staff.staffCode;
              await createOutboxEvent({
                organizationId,
                branchId: data.branchId || null,
                eventType: "user.welcome_credentials",
                idempotencyKey: `user-welcome:${staff._id}`,
                payload: {
                  userId: String(staff.userId),
                  staffId: String(staff._id),
                  staffName,
                },
                session,
              });
            } catch {
              // Non-blocking notification outbox
            }
          }

          return staff;
        });

        if (createdStaff?.avatarUrl) {
          commitAsset(createdStaff.avatarUrl).catch((err) =>
            console.warn("Failed to commit employee avatar (remove temp_upload tag)", err)
          );
        }

        return createdStaff;
      } catch (error) {
        if (error.code === 11000 && retries > 1) {
          retries--;
          continue; // Retry on duplicate key collision
        }
        throw error;
      }
    }
  }

  async getStaffById(id, organizationId, activeBranchId = null) {
    const staff = await this.staffRepo.findById(id, organizationId);
    if (!staff) {
      throw new AppError("Staff not found", 404);
    }

    if (activeBranchId) {
      const isAssigned = await this.staffBranchRepo.findOne(
        { staffId: id, branchId: activeBranchId, isActive: true },
        organizationId,
      );
      if (!isAssigned) {
        throw new AppError(
          "Access denied. Staff is not visible within your active branch scope.",
          403,
        );
      }
    }

    return staff;
  }

  async updateStaff(id, data, organizationId, actorId) {
    let previousAvatarUrl = null;
    let newAvatarUrl = undefined;
    const updatedStaff = await this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findById(id, organizationId);
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      previousAvatarUrl = staff.avatarUrl;
      if (Object.prototype.hasOwnProperty.call(data, "avatarUrl")) {
        newAvatarUrl = data.avatarUrl;
      }

      if (data.email) {
        const existingEmail = await this.staffRepo.findByEmail(
          data.email,
          organizationId,
        );
        if (existingEmail && existingEmail._id.toString() !== id.toString()) {
          throw new AppError(
            "Duplicate email address. Please use another value!",
            400,
          );
        }
      }

      if (data.phone) {
        const existingPhone = await this.staffRepo.findByPhone(
          data.phone,
          organizationId,
        );
        if (existingPhone && existingPhone._id.toString() !== id.toString()) {
          throw new AppError(
            "Duplicate phone number. Please use another value!",
            400,
          );
        }
      }

      // Lifecycle status transitions
      if (data.status && data.status !== staff.status) {
        const current = staff.status;
        const target = data.status;

        // Block invalid lifecycle states
        if (current === "inactive" && target === "suspended") {
          throw new AppError("Invalid lifecycle transition", 400);
        }

        // Update linked User status if needed
        if (staff.userId) {
          const linkedUser = await this.userRepo.findById(
            staff.userId,
            organizationId,
          );
          if (linkedUser) {
            if (target === "inactive") {
              linkedUser.status = "inactive";
              await linkedUser.save({ session });
            } else if (target === "suspended") {
              linkedUser.status = "suspended";
              await linkedUser.save({ session });
            }
          }
        }
      }

      // Handle User Link / Unlink based on userId in payload
      if (
        data.userId &&
        (typeof data.userId === "string" ? data.userId.trim().length > 0 : true)
      ) {
        const rawUserId = data.userId;
        let user;
        const isObjectIdLike =
          rawUserId instanceof mongoose.Types.ObjectId ||
          (typeof rawUserId === "string" &&
            mongoose.Types.ObjectId.isValid(rawUserId));

        if (isObjectIdLike) {
          user = await this.userRepo.findById(
            rawUserId,
            organizationId,
            [],
            null,
            session,
          );
        } else if (typeof rawUserId === "string") {
          const normalizedUsername = normalizeUsername(rawUserId);
          if (
            normalizedUsername &&
            typeof this.userRepo.findOne === "function"
          ) {
            user = await this.userRepo.findOne(
              { username: normalizedUsername },
              organizationId,
              [],
              null,
              session,
            );
          }
        }

        if (!user) {
          throw new AppError("User not found", 404);
        }

        const resolvedUserId = user._id;

        // If staff is not already connected to this exact user, validate and link
        if (
          !staff.userId ||
          staff.userId.toString() !== resolvedUserId.toString()
        ) {
          if (user.status !== "active") {
            throw new AppError(
              `User is ${user.status} and cannot be linked`,
              400,
            );
          }

          if (user.organizationId.toString() !== organizationId.toString()) {
            throw new AppError("Cross-organization linkage is prohibited", 400);
          }

          const existingLinkedStaff = await this.staffRepo.findOne(
            { userId: resolvedUserId, isDeleted: false },
            organizationId,
            [],
            null,
            session,
          );

          if (
            existingLinkedStaff &&
            existingLinkedStaff._id.toString() !== id.toString()
          ) {
            throw new AppError(
              "User is already linked to another active Staff",
              400,
            );
          }

          await assertStaffBranchSubsetOfUserAccess(user, id, organizationId);

          data.userId = resolvedUserId;
        } else {
          // Already connected to this exact user - preserve existing link
          data.userId = staff.userId;
        }
      } else if ("userId" in data || !data.userId) {
        // userId is not in payload or explicitly falsy (null / "") -> unlink user
        data.userId = null;
      }

      const updatePayload = { ...data };
      if (
        updatePayload.isServiceProvider === undefined &&
        (updatePayload.designation !== undefined || updatePayload.userId !== undefined)
      ) {
        const effectiveUserId =
          updatePayload.userId !== undefined ? updatePayload.userId : staff.userId;
        let linkedRoleName = null;
        if (effectiveUserId) {
          const roleMap = await loadStaffUserRoleMap(
            [{ _id: staff._id, userId: effectiveUserId }],
            User,
            session,
          );
          linkedRoleName = roleMap.get(String(staff._id)) || null;
        }
        updatePayload.isServiceProvider = resolveStaffIsServiceProvider(
          { designation: updatePayload.designation ?? staff.designation },
          linkedRoleName,
        );
      }

      const updatedStaff = await this.staffRepo.updateById(
        id,
        updatePayload,
        organizationId,
        actorId,
        session,
      );

      // Audit status changes
      if (data.status && data.status !== staff.status) {
        await this.auditLogService.createAuditLog(
          {
            entityType: "Staff",
            entityId: id,
            action: "STAFF_STATUS_UPDATED",
            description: `Staff status updated from ${staff.status} to ${data.status}`,
            metadata: { oldStatus: staff.status, newStatus: data.status },
            branchId: staff.branchId || null,
            actorId,
          },
          organizationId,
          actorId,
          session,
        );
      } else {
        await this.auditLogService.createAuditLog(
          {
            entityType: "Staff",
            entityId: id,
            action: "STAFF_UPDATED",
            description: "Staff profile details updated",
            metadata: { updatedFields: Object.keys(data) },
            branchId: staff.branchId || null,
            actorId,
          },
          organizationId,
          actorId,
          session,
        );
      }
      return updatedStaff;
    });

    // Lifecycle check: Delete previous avatar if replaced or cleared
    if (
      newAvatarUrl !== undefined &&
      previousAvatarUrl &&
      previousAvatarUrl !== newAvatarUrl
    ) {
      deleteFromCloudinary(previousAvatarUrl).catch((err) =>
        console.warn(
          "Non-blocking: Failed to delete previous avatar from Cloudinary",
          err
        )
      );
    }

    // Commit the newly uploaded avatar (removes 'temp_upload' tag)
    if (
      newAvatarUrl &&
      newAvatarUrl !== previousAvatarUrl
    ) {
      commitAsset(newAvatarUrl).catch((err) =>
        console.warn("Non-blocking: Failed to commit new avatar (remove temp_upload tag)", err)
      );
    }

    return updatedStaff;
  }

  async deleteStaff(id, organizationId, actorId) {
    return this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findById(id, organizationId);
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      // Soft delete primary document
      await staff.softDelete(actorId);

      // Set status to inactive
      staff.status = "inactive";
      await staff.save({ session });

      // Deactivate user account linkage
      if (staff.userId) {
        const linkedUser = await this.userRepo.findById(
          staff.userId,
          organizationId,
        );
        if (linkedUser) {
          linkedUser.status = "inactive";
          await linkedUser.save({ session });
        }
      }

      // Deactivate relationships
      await mongoose
        .model("StaffBranch")
        .updateMany(
          { staffId: id, organizationId },
          { $set: { isActive: false } },
          { session },
        );

      await mongoose
        .model("StaffService")
        .updateMany(
          { staffId: id, organizationId },
          { $set: { isActive: false } },
          { session },
        );

      // Audit log
      await this.auditLogService.createAuditLog(
        {
          entityType: "Staff",
          entityId: id,
          action: "STAFF_DELETED",
          description: "Staff member soft deleted",
          branchId: staff.branchId || null,
          actorId,
        },
        organizationId,
        actorId,
        session,
      );
      return true;
    });
  }

  async restoreStaff(id, organizationId, actorId) {
    return this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findByIdIncludeDeleted(
        id,
        organizationId,
      );
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      // Check phone, email, and staffCode uniqueness
      const existingEmail = await this.staffRepo.findByEmail(
        staff.email,
        organizationId,
      );
      if (existingEmail && existingEmail._id.toString() !== id.toString()) {
        throw new AppError(
          "Email is already in use by another active record",
          400,
        );
      }

      const existingPhone = await this.staffRepo.findByPhone(
        staff.phone,
        organizationId,
      );
      if (existingPhone && existingPhone._id.toString() !== id.toString()) {
        throw new AppError(
          "Phone is already in use by another active record",
          400,
        );
      }

      const existingCode = await this.staffRepo.findByCode(
        staff.staffCode,
        organizationId,
      );
      if (existingCode && existingCode._id.toString() !== id.toString()) {
        throw new AppError(
          "StaffCode is already in use by another active record",
          400,
        );
      }

      const restored = await this.staffRepo.reactivateById(
        id,
        organizationId,
        actorId,
      );

      await this.auditLogService.createAuditLog(
        {
          entityType: "Staff",
          entityId: id,
          action: "STAFF_REACTIVATED",
          description: "Staff member restored and reactivated",
          branchId: restored?.branchId || null,
          actorId,
        },
        organizationId,
        actorId,
        session,
      );
      return restored;
    });
  }

  async listStaff(filter = {}, options = {}, organizationId) {
    const queryFilter = { ...filter };
    delete queryFilter.context;
    const requestedContext = options.context || filter.context || null;
    const requiresServiceProviderOnly = isServiceProviderContext(requestedContext);

    if (options.branchId) {
      const branchAssignments = await this.staffBranchRepo.find(
        { branchId: options.branchId, isActive: true },
        { limit: 9999 },
        organizationId,
      );
      const staffIds = branchAssignments.data.map((b) => b.staffId);
      queryFilter._id = { $in: staffIds };
    }

    let result;
    let userRoleMap = new Map();

    if (requiresServiceProviderOnly) {
      const fullResult = await this.staffRepo.find(
        queryFilter,
        { ...options, all: true },
        organizationId,
      );
      const allRows = fullResult?.data || [];
      userRoleMap = await loadStaffUserRoleMap(allRows, User);
      const contextFiltered = filterStaffByContext(
        allRows,
        requestedContext,
        userRoleMap,
      );

      const isFetchAll =
        options.limit === "all" ||
        options.all === true ||
        options.all === "true" ||
        options.all === "all";
      const parsedPage = Math.max(1, Number(options.page) || 1);
      const parsedLimit = Math.max(1, Number(options.limit) || 10);
      const total = contextFiltered.length;
      const pagedRows = isFetchAll
        ? contextFiltered
        : contextFiltered.slice(
            (parsedPage - 1) * parsedLimit,
            parsedPage * parsedLimit,
          );

      result = {
        data: pagedRows,
        meta: {
          total,
          page: isFetchAll ? 1 : parsedPage,
          limit: isFetchAll ? total : parsedLimit,
          totalPages: isFetchAll ? 1 : Math.max(1, Math.ceil(total / parsedLimit)),
        },
      };
    } else {
      result = await this.staffRepo.find(queryFilter, options, organizationId);
      if (result?.data?.length) {
        userRoleMap = await loadStaffUserRoleMap(result.data, User);
      }
    }

    if (!result || !result.data || result.data.length === 0) {
      return result;
    }

    const staffIds = result.data.map((s) => s._id);

    // Fetch active branch assignments populated with Branch model data
    const assignmentsResult = await this.staffBranchRepo.find(
      { staffId: { $in: staffIds }, isActive: true },
      { limit: 9999, populate: ["branchId"] },
      organizationId,
    );

    const assignmentsByStaff = (assignmentsResult.data || []).reduce((acc, assignment) => {
      const sId = assignment.staffId?.toString();
      if (!acc[sId]) acc[sId] = [];
      acc[sId].push(assignment);
      return acc;
    }, {});

    const enrichedData = result.data.map((staffDoc) => {
      const staffObj = typeof staffDoc.toObject === "function" ? staffDoc.toObject() : { ...staffDoc };
      const sid = staffObj._id?.toString();
      const assignments = assignmentsByStaff[sid] || [];

      if (typeof staffObj.isServiceProvider !== "boolean") {
        staffObj.isServiceProvider = resolveStaffIsServiceProvider(
          staffObj,
          userRoleMap.get(sid) || null,
        );
      }

      // Include all branch assignments with populated branch data
      staffObj.branches = assignments.map((a) => ({
        branchId: a.branchId?._id || a.branchId,
        // branch: a.branchId && typeof a.branchId === "object" ? a.branchId : null,
        name: a.branchId?.name,
        isPrimary: a.isPrimary,
        isActive: a.isActive,
      }));

      return staffObj;
    });

    return {
      ...result,
      data: enrichedData,
    };
  }

  async linkUser(id, userId, organizationId, actorId) {
    return this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findById(
        id,
        organizationId,
        [],
        null,
        session,
      );
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      let user;
      let resolvedUserId = userId;

      const isObjectIdLike =
        userId instanceof mongoose.Types.ObjectId ||
        (typeof userId === "string" && mongoose.Types.ObjectId.isValid(userId));

      if (isObjectIdLike) {
        user = await this.userRepo.findById(
          userId,
          organizationId,
          [],
          null,
          session,
        );
      } else {
        try {
          user = await this.userRepo.findById(
            userId,
            organizationId,
            [],
            null,
            session,
          );
        } catch (error) {
          if (!error?.message?.includes("Cast to ObjectId")) {
            throw error;
          }
          user = null;
        }

        if (!user && typeof userId === "string") {
          const normalizedUsername = normalizeUsername(userId);
          if (!normalizedUsername) {
            throw new AppError("User selection is required", 400);
          }
          if (typeof this.userRepo.findOne === "function") {
            try {
              user = await this.userRepo.findOne(
                { username: normalizedUsername },
                organizationId,
                [],
                null,
                session,
              );
            } catch (error) {
              if (!error?.message?.includes("Cast to ObjectId")) {
                throw error;
              }
              user = null;
            }
          }
        }
      }

      if (!user) {
        throw new AppError("User not found", 404);
      }

      resolvedUserId = user._id || userId;

      // 1. Staff cannot already be linked to another User
      if (
        staff.userId &&
        staff.userId.toString() !== resolvedUserId.toString()
      ) {
        throw new AppError("Staff is already linked to another User", 400);
      }

      // 2. Validate User status
      if (user.status !== "active") {
        throw new AppError(`User is ${user.status} and cannot be linked`, 400);
      }

      // 3. Prevent cross-organization linking
      if (
        user.organizationId.toString() !== organizationId.toString() ||
        staff.organizationId.toString() !== organizationId.toString()
      ) {
        throw new AppError("Cross-organization linkage is prohibited", 400);
      }

      // 4. Verify User is not linked to another active Staff
      const linkedStaff = await this.staffRepo.findOne(
        { userId: resolvedUserId, isDeleted: false },
        organizationId,
        [],
        null,
        session,
      );
      if (linkedStaff && linkedStaff._id.toString() !== id.toString()) {
        throw new AppError(
          "User is already linked to another active Staff",
          400,
        );
      }

      // 5. Enforce invariant: Staff assigned branches ⊆ User authorized branches
      await assertStaffBranchSubsetOfUserAccess(user, id, organizationId);

      staff.userId = resolvedUserId;
      await staff.save({ session });

      await this.auditLogService.createAuditLog(
        {
          entityType: "Staff",
          entityId: id,
          action: "USER_LINKED",
          description: `User linked to Staff profile`,
          metadata: { userId: resolvedUserId },
          branchId: staff.branchId || null,
          actorId,
        },
        organizationId,
        actorId,
        session,
      );
      return staff;
    });
  }

  async unlinkUser(id, organizationId, actorId) {
    return this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findById(
        id,
        organizationId,
        [],
        null,
        session,
      );
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      if (!staff.userId) {
        throw new AppError("Staff is not linked to any User", 400);
      }

      const oldUserId = staff.userId;
      staff.userId = null;
      await staff.save({ session });

      await this.auditLogService.createAuditLog(
        {
          entityType: "Staff",
          entityId: id,
          action: "USER_UNLINKED",
          description: `User unlinked from Staff profile`,
          metadata: { userId: oldUserId },
          branchId: staff.branchId || null,
          actorId,
        },
        organizationId,
        actorId,
        session,
      );
      return staff;
    });
  }

  async assignBranch(id, branchId, isPrimary, organizationId, actorId) {
    return this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findById(id, organizationId);
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      const branch = await mongoose
        .model("Branch")
        .findOne({ _id: branchId, organizationId });
      if (!branch) {
        throw new AppError("Branch not found", 404);
      }

      // Enforce invariant: Staff assigned branches ⊆ User authorized branches
      if (staff.userId) {
        const linkedUser = await this.userRepo.findById(
          staff.userId,
          organizationId,
          [],
          null,
          session,
        );
        if (linkedUser) {
          await assertStaffBranchSubsetOfUserAccess(
            linkedUser,
            id,
            organizationId,
            branchId,
          );
        }
      }

      const existingAssignment = await this.staffBranchRepo.findOne(
        { staffId: id, branchId, isActive: true },
        organizationId,
      );
      if (existingAssignment) {
        throw new AppError("Branch is already assigned to Staff", 400);
      }

      // Check count of active branch assignments
      const activeCount = await mongoose
        .model("StaffBranch")
        .countDocuments({
          staffId: id,
          organizationId,
          isActive: true,
        })
        .session(session);

      let primaryToAssign = isPrimary;
      if (activeCount === 0) {
        primaryToAssign = true;
      }

      if (primaryToAssign) {
        await mongoose
          .model("StaffBranch")
          .updateMany(
            { staffId: id, organizationId },
            { $set: { isPrimary: false } },
            { session },
          );
      }

      const assignment = await this.staffBranchRepo.create(
        { staffId: id, branchId, isPrimary: primaryToAssign, isActive: true },
        organizationId,
        actorId,
        session,
      );

      await this.auditLogService.createAuditLog(
        {
          entityType: "StaffBranch",
          entityId: assignment._id,
          action: "BRANCH_ASSIGNED",
          description: `Branch assigned to Staff member`,
          metadata: { branchId },
          branchId,
          actorId,
        },
        organizationId,
        actorId,
        session,
      );
      return assignment;
    });
  }

  async removeBranch(id, branchId, organizationId, actorId) {
    return this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findById(id, organizationId);
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      const assignment = await this.staffBranchRepo.findOne(
        { staffId: id, branchId, isActive: true },
        organizationId,
      );
      if (!assignment) {
        throw new AppError("Branch assignment not found", 404);
      }

      // Safety Invariant: Check for future active appointments at this branch before deactivating
      const Appointment = mongoose.model("Appointment");
      const futureAppointments = await Appointment.find({
        organizationId,
        staffId: id,
        branchId,
        isDeleted: false,
        status: { $in: ["scheduled", "in_progress"] },
        startAt: { $gte: new Date() },
      })
        .select("appointmentCode appointmentDate startTime endTime")
        .session(session)
        .lean();

      if (futureAppointments.length > 0) {
        throw new AppError(
          `Cannot remove branch assignment: staff has ${futureAppointments.length} future active appointment(s) at this branch. Please reassign or reschedule these appointments first.`,
          409,
          {
            conflictType: "STAFF_BRANCH_REMOVAL_CONFLICT",
            futureAppointmentCount: futureAppointments.length,
            appointments: futureAppointments.map((a) => ({
              id: a._id.toString(),
              appointmentCode: a.appointmentCode,
              date: a.appointmentDate,
              time: `${a.startTime} - ${a.endTime}`,
            })),
          },
        );
      }

      const wasPrimary = assignment.isPrimary;
      assignment.isActive = false;
      assignment.isPrimary = false;
      await assignment.save({ session });

      if (wasPrimary) {
        // Promote the oldest remaining active branch assignment
        const remaining = await mongoose
          .model("StaffBranch")
          .find({ staffId: id, organizationId, isActive: true })
          .sort({ createdAt: 1 })
          .session(session);

        if (remaining.length > 0) {
          const nextPrimary = remaining[0];
          nextPrimary.isPrimary = true;
          await nextPrimary.save({ session });
        }
      }

      await this.auditLogService.createAuditLog(
        {
          entityType: "StaffBranch",
          entityId: assignment._id,
          action: "BRANCH_REMOVED",
          description: `Branch assignment deactivated`,
          metadata: { branchId },
          branchId,
          actorId,
        },
        organizationId,
        actorId,
        session,
      );
      return true;
    });
  }

  async assignService(id, serviceId, organizationId, actorId) {
    return this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findById(id, organizationId);
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      const service = await mongoose
        .model("Service")
        .findOne({ _id: serviceId, organizationId });
      if (!service) {
        throw new AppError("Service not found", 404);
      }

      const existingMapping = await this.staffServiceRepo.findOne(
        { staffId: id, serviceId, isActive: true },
        organizationId,
      );
      if (existingMapping) {
        throw new AppError("Service capability already assigned", 400);
      }

      const mapping = await this.staffServiceRepo.create(
        { staffId: id, serviceId, isActive: true },
        organizationId,
        actorId,
        session,
      );

      await this.auditLogService.createAuditLog(
        {
          entityType: "StaffService",
          entityId: mapping._id,
          action: "SERVICE_ASSIGNED",
          description: `Service capability assigned to Staff member`,
          metadata: { serviceId },
          branchId: staff.branchId || null,
          actorId,
        },
        organizationId,
        actorId,
        session,
      );
      return mapping;
    });
  }

  async removeService(id, serviceId, organizationId, actorId) {
    return this.runTransaction(async (session) => {
      const staff = await this.staffRepo.findById(id, organizationId);
      if (!staff) {
        throw new AppError("Staff not found", 404);
      }

      const mapping = await this.staffServiceRepo.findOne(
        { staffId: id, serviceId, isActive: true },
        organizationId,
      );
      if (!mapping) {
        throw new AppError("Service capability mapping not found", 404);
      }

      mapping.isActive = false;
      await mapping.save({ session });

      await this.auditLogService.createAuditLog(
        {
          entityType: "StaffService",
          entityId: mapping._id,
          action: "SERVICE_REMOVED",
          description: `Service capability mapping deactivated`,
          metadata: { serviceId },
          branchId: staff.branchId || null,
          actorId,
        },
        organizationId,
        actorId,
        session,
      );
      return true;
    });
  }

  async getStaffBranches(id, organizationId) {
    const staff = await this.staffRepo.findById(id, organizationId);
    if (!staff) {
      throw new AppError("Staff not found", 404);
    }
    const result = await this.staffBranchRepo.find(
      { staffId: id, isActive: true },
      { limit: 9999, populate: ["branchId"] },
      organizationId,
    );
    return result.data;
  }

  async getStaffServices(id, organizationId) {
    const staff = await this.staffRepo.findById(id, organizationId);
    if (!staff) {
      throw new AppError("Staff not found", 404);
    }
    const result = await this.staffServiceRepo.find(
      { staffId: id, isActive: true },
      { limit: 9999, populate: ["serviceId"] },
      organizationId,
    );
    return result.data;
  }
}
