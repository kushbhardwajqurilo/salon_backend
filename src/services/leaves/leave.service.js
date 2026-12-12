import mongoose from "mongoose";
import { runInTransaction } from "../../utils/transaction.js";
import { LeaveRepository } from "../../repositories/leaves/leave.repository.js";
import { StaffRepository } from "../../repositories/staff/staff.repository.js";
import { StaffBranchRepository } from "../../repositories/staff/staffBranch.repository.js";
import { UserRepository } from "../../repositories/users/user.repository.js";
import { RoleRepository } from "../../repositories/roles/role.repository.js";
import { AuditLogService } from "../audit/auditLog.service.js";
import { LeaveEntitlementService } from "../leavePolicies/leaveEntitlement.service.js";
import { Sequence } from "../../models/sequence/sequence.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Appointment } from "../../models/appointments/appointment.model.js";
import { parseLocalToUTC } from "../appointments/appointment.service.js";
import { AppError } from "../../utils/errors.js";
import { emitLeaveStatusOutboxEvent } from "./leaveNotificationOutbox.service.js";
import {
  enumerateDates,
  toDateOnlyStr,
  toUTCDate,
  MAX_LEAVE_DAYS,
} from "../../utils/date.js";

const MANAGE_PERMISSION = "employees.leaves.manage";
const ACTIVE_STAFF_STATUS = "active";
const LEAVE_CODE_PREFIX = "LV-";
const LEAVE_CODE_RETRY_LIMIT = 3;
const MUTABLE_FIELDS = new Set([
  "leaveType",
  "startDate",
  "endDate",
  "reason",
  "isPartialDay",
  "dayPart",
  "startTime",
  "endTime",
]);
const IMMUTABLE_FIELDS = [
  "status",
  "staffId",
  "branchId",
  "organizationId",
  "leaveCode",
  "dates",
  "submittedBy",
  "submittedFor",
  "reviewedBy",
  "reviewedAt",
  "reviewNote",
  "cancelledBy",
  "cancelledAt",
  "cancelReason",
];

const isObjectIdEqual = (left, right) => {
  if (!left || !right) {
    return false;
  }
  return left.toString() === right.toString();
};

const normalizeId = (value) => {
  if (!value) {
    return null;
  }
  if (typeof value === "object" && value._id) {
    return value._id.toString();
  }
  return value.toString();
};
const normalizeName = (value) => {
  if (!value) {
    return null;
  }
  if (typeof value === "object" && value.name) {
    return value.name.toString();
  }
  return value.toString();
};

const normalizeDateTime = (value) => {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const isVersionConflict = (error) =>
  error instanceof mongoose.Error.VersionError ||
  error?.name === "VersionError";

const isDuplicateKey = (error) => error?.code === 11000;

const isOverlapDuplicate = (error) => {
  const keyPattern = error?.keyPattern || {};
  if (keyPattern.dates) {
    return true;
  }
  const message = `${error?.message || ""} ${error?.errmsg || ""}`;
  return message.includes("dates");
};

const isLeaveCodeDuplicate = (error) => {
  const keyPattern = error?.keyPattern || {};
  if (keyPattern.leaveCode) {
    return true;
  }
  const message = `${error?.message || ""} ${error?.errmsg || ""}`;
  return message.includes("leaveCode");
};

export class LeaveService {
  constructor(deps = {}) {
    this.leaveRepo = deps.leaveRepo || new LeaveRepository();
    this.staffRepo = deps.staffRepo || new StaffRepository();
    this.staffBranchRepo = deps.staffBranchRepo || new StaffBranchRepository();
    this.userRepo = deps.userRepo || new UserRepository();
    this.roleRepo = deps.roleRepo || new RoleRepository();
    this.auditLogService = deps.auditLogService || new AuditLogService();
    this.entitlementService = deps.entitlementService || new LeaveEntitlementService();
  }

  async runTransaction(operation) {
    return await runInTransaction(operation, { requireTransaction: true });
  }

  calculateLeaveInstants(data, branchTimezone = "Asia/Kolkata") {
    const tz = branchTimezone || "Asia/Kolkata";
    const startDateStr = typeof data.startDate === "string" ? data.startDate : toDateOnlyStr(data.startDate);
    const endDateStr = typeof data.endDate === "string" ? data.endDate : toDateOnlyStr(data.endDate);

    if (data.isPartialDay) {
      let startTimeStr = data.startTime;
      let endTimeStr = data.endTime;

      if (data.dayPart === "first_half") {
        startTimeStr = startTimeStr || "09:00";
        endTimeStr = endTimeStr || "14:00";
      } else if (data.dayPart === "second_half") {
        startTimeStr = startTimeStr || "14:00";
        endTimeStr = endTimeStr || "19:00";
      }

      const startAt = parseLocalToUTC(startDateStr, startTimeStr, tz);
      const endAt = parseLocalToUTC(endDateStr, endTimeStr, tz);

      return {
        isPartialDay: true,
        dayPart: data.dayPart || "custom",
        startTime: startTimeStr,
        endTime: endTimeStr,
        startAt,
        endAt,
      };
    }

    // Full-day leave: 00:00 local of startDate to 24:00 local of endDate
    const startAt = parseLocalToUTC(startDateStr, "00:00", tz);
    const endAt = new Date(parseLocalToUTC(endDateStr, "00:00", tz).getTime() + 24 * 60 * 60 * 1000);

    return {
      isPartialDay: false,
      dayPart: null,
      startTime: null,
      endTime: null,
      startAt,
      endAt,
    };
  }

  async createLeave(data, organizationId, branchId, actorId) {
    this.assertBranchScope(branchId);

    let retries = LEAVE_CODE_RETRY_LIMIT;
    while (retries > 0) {
      try {
        return await this.runTransaction(async (session) => {
          const actorUser = await this.getActorUser(
            actorId,
            organizationId,
            session,
          );
          const actorPermissions = await this.getActorPermissions(
            actorUser,
            session,
          );
          const { staffId, submittedFor } = await this.resolveTargetStaff(
            data.staffId,
            organizationId,
            actorId,
            actorPermissions,
            session,
          );

          await this.validateStaffEligibility(
            staffId,
            organizationId,
            branchId,
            session,
          );
          const { startDate, endDate, dates } = this.buildDateRange(
            data.startDate,
            data.endDate,
          );

          const overlap = await this.leaveRepo.findOverlapping(
            staffId,
            startDate,
            endDate,
            organizationId,
            null,
            session,
          );
          if (overlap) {
            throw new AppError(
              "Leave request overlaps with an existing leave",
              400,
            );
          }

          const branch = await Branch.findOne({ _id: branchId, organizationId }).session(session);
          const branchTz = branch?.timezone || "Asia/Kolkata";
          const { isPartialDay, dayPart, startTime, endTime, startAt, endAt } =
            this.calculateLeaveInstants(data, branchTz);

          const leaveCode = await this.generateLeaveCode(
            organizationId,
            session,
          );
          const leave = await this.leaveRepo.create(
            {
              branchId,
              staffId,
              leaveCode,
              leaveType: data.leaveType,
              startDate,
              endDate,
              dates,
              reason: data.reason,
              status: "pending",
              submittedBy: actorId,
              submittedFor,
              isPartialDay,
              dayPart,
              startTime,
              endTime,
              startAt,
              endAt,
            },
            organizationId,
            actorId,
            session,
          );

          await this.auditLogService.createAuditLog(
            {
              entityType: "Leave",
              entityId: leave._id,
              action: "LEAVE_REQUESTED",
              description: `Leave requested with code ${leaveCode}`,
              metadata: {
                leaveCode,
                staffId,
                branchId,
                startDate: toDateOnlyStr(startDate),
                endDate: toDateOnlyStr(endDate),
                leaveType: data.leaveType,
                submittedFor,
                isPartialDay,
                dayPart,
                startTime,
                endTime,
              },
              branchId,
              actorId,
            },
            organizationId,
            actorId,
            session,
          );

          return this.toLeaveDTO(leave);
        });
      } catch (error) {
        if (isDuplicateKey(error) && isOverlapDuplicate(error)) {
          throw new AppError(
            "Leave request overlaps with an existing leave",
            400,
          );
        }
        if (
          isDuplicateKey(error) &&
          isLeaveCodeDuplicate(error) &&
          retries > 1
        ) {
          retries -= 1;
          continue;
        }
        if (isVersionConflict(error)) {
          throw new AppError("Concurrent leave update conflict", 409);
        }
        throw error;
      }
    }

    throw new AppError("Unable to generate a unique leave code", 500);
  }

  async listLeaves(filter = {}, options = {}, organizationId, branchId) {
    const queryFilter = { ...filter };
    if (branchId) {
      const assignmentsResult =
        typeof this.staffBranchRepo.find === "function"
          ? await this.staffBranchRepo.find(
              { branchId, isActive: true },
              { all: true, select: "staffId" },
              organizationId,
            )
          : null;
      const branchStaffIds = (assignmentsResult?.data || [])
        .map((assignment) => assignment.staffId)
        .filter(Boolean);

      if (branchStaffIds.length > 0) {
        queryFilter.$and = [
          ...(queryFilter.$and || []),
          { $or: [{ branchId }, { staffId: { $in: branchStaffIds } }] },
        ];
      } else {
        queryFilter.branchId = branchId;
      }
    }

    const populate = options.populate || [
      { path: "staffId", select: "name" },
      { path: "branchId", select: "name" },
    ];
    const result = await this.leaveRepo.find(
      queryFilter,
      {
        ...options,
        select: "-dates -__v -isDeleted -deletedAt -deletedBy",
        populate,
      },
      organizationId,
    );

    return {
      data: result.data.map((leave) => this.toLeaveDTO(leave)),
      meta: result.meta,
    };
  }

  async getLeaveById(id, organizationId, branchId) {
    const leave = await this.leaveRepo.findById(
      id,
      organizationId,
      [
        { path: "staffId", select: "name" },
        { path: "branchId", select: "name" },
        { path: "submittedBy", select: "name" },
        { path: "cancelledBy", select: "name" },
      ],
      "-dates -__v -isDeleted -deletedAt -deletedBy",
    );
    if (!leave) {
      throw new AppError("Leave not found", 404);
    }

    await this.assertLeaveBranchVisibility(leave, branchId, organizationId);
    return this.toLeaveDTO(leave);
  }

  async updateLeave(id, data, organizationId, branchId, actorId) {
    this.assertBranchScope(branchId);
    this.assertNoImmutableFieldChanges(data);

    try {
      return await this.runTransaction(async (session) => {
        const leave = await this.leaveRepo.findById(
          id,
          organizationId,
          [],
          null,
          session,
        );
        if (!leave) {
          throw new AppError("Leave not found", 404);
        }

        await this.assertLeaveBranchVisibility(leave, branchId, organizationId);
        this.assertPendingStatus(leave, "Only pending leaves can be updated");

        const actorUser = await this.getActorUser(
          actorId,
          organizationId,
          session,
        );
        const actorPermissions = await this.getActorPermissions(
          actorUser,
          session,
        );
        if (
          !isObjectIdEqual(leave.submittedBy, actorId) &&
          !actorPermissions.includes(MANAGE_PERMISSION)
        ) {
          throw new AppError(
            "Access denied. You do not have the required permissions.",
            403,
          );
        }

        await this.validateStaffEligibility(
          leave.staffId,
          organizationId,
          leave.branchId,
          session,
        );

        const merged = {
          leaveType: data.leaveType ?? leave.leaveType,
          startDate: data.startDate ?? toDateOnlyStr(leave.startDate),
          endDate: data.endDate ?? toDateOnlyStr(leave.endDate),
          reason: data.reason ?? leave.reason,
          isPartialDay: data.isPartialDay !== undefined ? data.isPartialDay : Boolean(leave.isPartialDay),
          dayPart: data.dayPart !== undefined ? data.dayPart : leave.dayPart,
          startTime: data.startTime !== undefined ? data.startTime : leave.startTime,
          endTime: data.endTime !== undefined ? data.endTime : leave.endTime,
        };
        const { startDate, endDate, dates } = this.buildDateRange(
          merged.startDate,
          merged.endDate,
        );

        const overlap = await this.leaveRepo.findOverlapping(
          leave.staffId,
          startDate,
          endDate,
          organizationId,
          leave._id,
          session,
        );
        if (overlap) {
          throw new AppError(
            "Leave request overlaps with an existing leave",
            400,
          );
        }

        const branch = await Branch.findOne({ _id: leave.branchId, organizationId }).session(session);
        const branchTz = branch?.timezone || "Asia/Kolkata";
        const { isPartialDay, dayPart, startTime, endTime, startAt, endAt } =
          this.calculateLeaveInstants(merged, branchTz);

        const updatedFields = [];
        for (const field of MUTABLE_FIELDS) {
          if (field in data) {
            updatedFields.push(field);
          }
        }

        const updatedLeave = await this.leaveRepo.updateById(
          id,
          {
            leaveType: merged.leaveType,
            startDate,
            endDate,
            dates,
            reason: merged.reason,
            isPartialDay,
            dayPart,
            startTime,
            endTime,
            startAt,
            endAt,
          },
          organizationId,
          actorId,
          session,
        );

        await this.auditLogService.createAuditLog(
          {
            entityType: "Leave",
            entityId: updatedLeave._id,
            action: "LEAVE_UPDATED",
            description: `Leave updated for code ${updatedLeave.leaveCode}`,
            metadata: {
              leaveCode: updatedLeave.leaveCode,
              updatedFields,
            },
              branchId: updatedLeave.branchId,
              actorId,
            },
            organizationId,
            actorId,
            session,
          );

        return this.toLeaveDTO(updatedLeave);
      });
    } catch (error) {
      if (isDuplicateKey(error) && isOverlapDuplicate(error)) {
        throw new AppError(
          "Leave request overlaps with an existing leave",
          400,
        );
      }
      if (isVersionConflict(error)) {
        throw new AppError("Concurrent leave update conflict", 409);
      }
      throw error;
    }
  }

  async getLeaveConflicts(id, organizationId, branchId, actorId) {
    const leave = await this.leaveRepo.findById(id, organizationId);
    if (!leave) {
      throw new AppError("Leave not found", 404);
    }

    await this.assertLeaveBranchVisibility(leave, branchId, organizationId);

    let startAt = leave.startAt;
    let endAt = leave.endAt;

    if (!startAt || !endAt) {
      const branch = await Branch.findOne({ _id: leave.branchId, organizationId });
      const instants = this.calculateLeaveInstants(leave, branch?.timezone);
      startAt = instants.startAt;
      endAt = instants.endAt;
    }

    const staffId = leave.staffId?._id || leave.staffId;
    const conflictFilter = {
      organizationId,
      staffId,
      isDeleted: false,
      status: { $in: ["scheduled", "in_progress"] },
    };

    if (leave.isPartialDay && startAt && endAt) {
      conflictFilter.startAt = { $lt: endAt };
      conflictFilter.endAt = { $gt: startAt };
    } else {
      conflictFilter.appointmentDate = { $in: leave.dates };
    }

    const conflictingAppointments = await Appointment.find(conflictFilter)
      .populate("customerId", "name")
      .populate("branchId", "name")
      .sort({ startAt: 1 })
      .lean()
      .exec();

    const conflicts = conflictingAppointments.map((apt) => ({
      id: apt._id.toString(),
      appointmentCode: apt.appointmentCode,
      customerName: apt.customerId?.name || "Walk-in Customer",
      branchId: normalizeId(apt.branchId),
      branchName: apt.branchId?.name ?? null,
      serviceNames: (apt.services || []).map((s) => s.name),
      startTime: apt.startTime,
      endTime: apt.endTime,
      appointmentDate: apt.appointmentDate,
      startAt: apt.startAt,
      endAt: apt.endAt,
    }));

    return {
      count: conflicts.length,
      conflicts,
    };
  }

  async approveLeave(id, reviewNote, organizationId, actorId, options = {}) {
    try {
      return await this.runTransaction(async (session) => {
        const leave = await this.leaveRepo.findById(
          id,
          organizationId,
          [],
          null,
          session,
        );
        if (!leave) {
          throw new AppError("Leave not found", 404);
        }

        const actorUser = await this.getActorUser(
          actorId,
          organizationId,
          session,
        );
        const actorPermissions = await this.getActorPermissions(
          actorUser,
          session,
        );
        this.assertManagePermission(actorPermissions);
        this.assertPendingStatus(leave, "Only pending leaves can be approved");

        if (isObjectIdEqual(leave.submittedBy, actorId)) {
          throw new AppError(
            "You cannot approve/reject your own leave request",
            403,
          );
        }

        // Determine startAt / endAt for conflict check
        let startAt = leave.startAt;
        let endAt = leave.endAt;
        if (!startAt || !endAt) {
          const branch = await Branch.findOne({ _id: leave.branchId, organizationId }).session(session);
          const instants = this.calculateLeaveInstants(leave, branch?.timezone);
          startAt = instants.startAt;
          endAt = instants.endAt;
        }

        // Atomic Invariant Check: Query conflicts atomically inside transaction session
        const staffId = leave.staffId?._id || leave.staffId;
        const conflictFilter = {
          organizationId,
          staffId,
          isDeleted: false,
          status: { $in: ["scheduled", "in_progress"] },
        };

        if (leave.isPartialDay && startAt && endAt) {
          conflictFilter.startAt = { $lt: endAt };
          conflictFilter.endAt = { $gt: startAt };
        } else {
          conflictFilter.appointmentDate = { $in: leave.dates };
        }

        const conflictingAppointments = await Appointment.find(conflictFilter)
          .populate("customerId", "name")
          .populate("branchId", "name")
          .session(session)
          .lean()
          .exec();

        if (conflictingAppointments.length > 0) {
          const formattedConflicts = conflictingAppointments.map((apt) => ({
            id: apt._id.toString(),
            appointmentCode: apt.appointmentCode,
            customerName: apt.customerId?.name || "Walk-in Customer",
            branchId: normalizeId(apt.branchId),
            branchName: apt.branchId?.name ?? null,
            serviceNames: (apt.services || []).map((s) => s.name),
            startTime: apt.startTime,
            endTime: apt.endTime,
            appointmentDate: apt.appointmentDate,
          }));

          throw new AppError(
            "Cannot approve leave: conflicting appointments exist",
            409,
            {
              count: formattedConflicts.length,
              conflicts: formattedConflicts,
            }
          );
        }

        const entitlement = await this.entitlementService.evaluateLeaveEntitlement({
          organizationId,
          branchId: leave.branchId,
          staffId,
          leaveType: leave.leaveType,
          dates: leave.dates || [toDateOnlyStr(leave.startDate)],
          isPartialDay: Boolean(leave.isPartialDay),
          asOfDate: leave.startDate || new Date(),
          actorId,
          session,
        });

        const approvalUpdate = {
          status: "approved",
          reviewedBy: actorId,
          reviewedAt: new Date(),
          reviewNote: reviewNote || null,
        };

        if (entitlement.source === "central_policy" && entitlement.policy) {
          if (entitlement.insufficientBalance) {
            throw new AppError("Insufficient paid leave balance for this policy", 400, {
              availableBalance: entitlement.availableBalance,
              chargeableDays: entitlement.chargeableDays,
            });
          }
          if (entitlement.requiresManagerSplitConfirmation && !options.confirmSplit) {
            throw new AppError(
              "Requested leave exceeds paid balance; manager confirmation is required to split into paid and unpaid days",
              409,
              {
                requiresManagerSplitConfirmation: true,
                paidDays: entitlement.paidDays,
                unpaidDays: entitlement.unpaidDays,
                chargeableDays: entitlement.chargeableDays,
              }
            );
          }

          approvalUpdate.leavePolicyId = entitlement.policy._id;
          approvalUpdate.isUnpaid = entitlement.isUnpaid;
          approvalUpdate.chargeableDays = entitlement.chargeableDays;
          approvalUpdate.paidDays = entitlement.paidDays;
          approvalUpdate.unpaidDays = entitlement.unpaidDays;
          approvalUpdate.managerConfirmedSplit = Boolean(options.confirmSplit);
          approvalUpdate.policySnapshot = {
            code: entitlement.policy.code,
            name: entitlement.policy.name,
            isPaid: entitlement.policy.isPaid,
            excessBehavior: entitlement.policy.excessBehavior,
            allowNegativeBalance: entitlement.policy.allowNegativeBalance,
            negativeBalancePayrollTreatment: entitlement.policy.negativeBalancePayrollTreatment,
          };

          if (entitlement.paidDays > 0) {
            await this.entitlementService.applyApprovalDeduction({
              organizationId,
              staffId,
              leaveId: leave._id,
              policy: entitlement.policy,
              paidDays: entitlement.paidDays,
              periodYear: entitlement.periodYear,
              actorId,
              session,
            });
          }
        }

        const updatedLeave = await this.leaveRepo.updateById(
          id,
          approvalUpdate,
          organizationId,
          actorId,
          session,
        );

        await this.auditLogService.createAuditLog(
          {
            entityType: "Leave",
            entityId: updatedLeave._id,
            action: "LEAVE_APPROVED",
            description: `Leave approved for code ${updatedLeave.leaveCode}`,
            metadata: {
              leaveCode: updatedLeave.leaveCode,
              reviewedBy: actorId,
              reviewNote: reviewNote || null,
            },
            branchId: updatedLeave.branchId,
            actorId,
          },
          organizationId,
          actorId,
          session,
        );

        await emitLeaveStatusOutboxEvent({
          eventType: "leave.approved",
          leave: updatedLeave,
          organizationId,
          session,
        });

        return this.toLeaveDTO(updatedLeave);
      });
    } catch (error) {
      if (isVersionConflict(error)) {
        throw new AppError("Concurrent leave update conflict", 409);
      }
      throw error;
    }
  }

  async rejectLeave(id, reviewNote, organizationId, actorId) {
    try {
      return await this.runTransaction(async (session) => {
        const leave = await this.leaveRepo.findById(
          id,
          organizationId,
          [],
          null,
          session,
        );
        if (!leave) {
          throw new AppError("Leave not found", 404);
        }

        const actorUser = await this.getActorUser(
          actorId,
          organizationId,
          session,
        );
        const actorPermissions = await this.getActorPermissions(
          actorUser,
          session,
        );
        this.assertManagePermission(actorPermissions);
        this.assertPendingStatus(leave, "Only pending leaves can be rejected");

        if (isObjectIdEqual(leave.submittedBy, actorId)) {
          throw new AppError(
            "You cannot approve/reject your own leave request",
            403,
          );
        }
        if (!reviewNote?.trim()) {
          throw new AppError("Review note is required", 400);
        }

        const now = new Date();
        const updatedLeave = await this.leaveRepo.updateById(
          id,
          {
            status: "rejected",
            reviewedBy: actorId,
            reviewedAt: now,
            reviewNote: reviewNote.trim(),
          },
          organizationId,
          actorId,
          session,
        );

        await this.auditLogService.createAuditLog(
          {
            entityType: "Leave",
            entityId: updatedLeave._id,
            action: "LEAVE_REJECTED",
            description: `Leave rejected for code ${updatedLeave.leaveCode}`,
            metadata: {
              leaveCode: updatedLeave.leaveCode,
              reviewedBy: actorId,
              reviewNote: reviewNote.trim(),
            },
            branchId: updatedLeave.branchId,
            actorId,
          },
          organizationId,
          actorId,
          session,
        );

        await emitLeaveStatusOutboxEvent({
          eventType: "leave.rejected",
          leave: updatedLeave,
          organizationId,
          session,
        });

        return this.toLeaveDTO(updatedLeave);
      });
    } catch (error) {
      if (isVersionConflict(error)) {
        throw new AppError("Concurrent leave update conflict", 409);
      }
      throw error;
    }
  }

  async cancelLeave(id, cancelReason, organizationId, actorId) {
    try {
      return await this.runTransaction(async (session) => {
        const leave = await this.leaveRepo.findById(
          id,
          organizationId,
          [],
          null,
          session,
        );
        if (!leave) {
          throw new AppError("Leave not found", 404);
        }

        const actorUser = await this.getActorUser(
          actorId,
          organizationId,
          session,
        );
        const actorPermissions = await this.getActorPermissions(
          actorUser,
          session,
        );
        const canManage = actorPermissions.includes(MANAGE_PERMISSION);

        if (!cancelReason?.trim()) {
          throw new AppError("Cancel reason is required", 400);
        }

        if (leave.status === "pending") {
          if (!isObjectIdEqual(leave.submittedBy, actorId) && !canManage) {
            throw new AppError(
              "Access denied. You do not have the required permissions.",
              403,
            );
          }
        } else if (leave.status === "approved") {
          if (!canManage) {
            throw new AppError(
              "Access denied. You do not have the required permissions.",
              403,
            );
          }
        } else {
          throw new AppError("Invalid leave status transition", 400);
        }

        const previousStatus = leave.status;
        const now = new Date();
        const updatedLeave = await this.leaveRepo.updateById(
          id,
          {
            status: "cancelled",
            cancelledBy: actorId,
            cancelledAt: now,
            cancelReason: cancelReason.trim(),
          },
          organizationId,
          actorId,
          session,
        );

        if (previousStatus === "approved" && leave.leavePolicyId && leave.paidDays > 0) {
          const periodYear = Number(toDateOnlyStr(leave.startDate).slice(0, 4));
          await this.entitlementService.reverseApprovalDeduction({
            organizationId,
            staffId: leave.staffId?._id || leave.staffId,
            leaveId: leave._id,
            leavePolicyId: leave.leavePolicyId,
            paidDays: leave.paidDays,
            periodYear,
            actorId,
            session,
          });
        }

        await this.auditLogService.createAuditLog(
          {
            entityType: "Leave",
            entityId: updatedLeave._id,
            action: "LEAVE_CANCELLED",
            description: `Leave cancelled for code ${updatedLeave.leaveCode}`,
            metadata: {
              leaveCode: updatedLeave.leaveCode,
              cancelReason: cancelReason.trim(),
              previousStatus,
            },
            branchId: updatedLeave.branchId,
            actorId,
          },
          organizationId,
          actorId,
          session,
        );

        await emitLeaveStatusOutboxEvent({
          eventType: "leave.cancelled",
          leave: updatedLeave,
          organizationId,
          session,
        });

        return this.toLeaveDTO(updatedLeave);
      });
    } catch (error) {
      if (isVersionConflict(error)) {
        throw new AppError("Concurrent leave update conflict", 409);
      }
      throw error;
    }
  }

  async getActorUser(actorId, organizationId, session) {
    const actorUser = await this.userRepo.findById(
      actorId,
      organizationId,
      [],
      null,
      session,
    );
    if (!actorUser) {
      throw new AppError("Access denied. Actor user not found.", 403);
    }
    return actorUser;
  }

  async getActorPermissions(actorUser, session) {
    const roleId = actorUser.role?._id || actorUser.role;
    const role = await this.roleRepo.findOne(
      { _id: roleId },
      ["permissions"],
      null,
      session,
    );
    if (!role) {
      throw new AppError("Access denied. Role not found.", 403);
    }
    return (role.permissions || []).map((permission) => permission.name);
  }

  async resolveTargetStaff(
    inputStaffId,
    organizationId,
    actorId,
    actorPermissions,
    session,
  ) {
    const actorStaff = await this.staffRepo.findOne(
      { userId: actorId, isDeleted: false },
      organizationId,
      [],
      null,
      session,
    );

    if (!inputStaffId) {
      if (!actorStaff) {
        throw new AppError(
          "This account is not linked to an active staff profile. Please contact an administrator.",
          403,
        );
      }
      return { staffId: actorStaff._id, submittedFor: "self" };
    }

    const targetStaff = await this.staffRepo.findById(
      inputStaffId,
      organizationId,
      [],
      null,
      session,
    );
    if (!targetStaff) {
      throw new AppError("Staff not found", 404);
    }

    const isSelf =
      actorStaff && isObjectIdEqual(actorStaff._id, targetStaff._id);
    if (!isSelf && !actorPermissions.includes(MANAGE_PERMISSION)) {
      throw new AppError(
        "Access denied. You do not have the required permissions.",
        403,
      );
    }

    return {
      staffId: targetStaff._id,
      submittedFor: isSelf ? "self" : "staff",
    };
  }

  async validateStaffEligibility(staffId, organizationId, branchId, session) {
    const staff = await this.staffRepo.findById(
      staffId,
      organizationId,
      [],
      null,
      session,
    );
    if (!staff) {
      throw new AppError("Staff not found", 404);
    }
    if (staff.status !== ACTIVE_STAFF_STATUS) {
      throw new AppError("Staff is not active", 400);
    }

    const assignment = await this.staffBranchRepo.findOne(
      { staffId, branchId, isActive: true },
      organizationId,
    );
    if (!assignment) {
      throw new AppError("Staff is not assigned to this branch", 403);
    }

    return staff;
  }

  buildDateRange(startDateInput, endDateInput) {
    const startDate = toUTCDate(startDateInput);
    const endDate = toUTCDate(endDateInput);

    if (endDate < startDate) {
      throw new AppError(
        "endDate must be greater than or equal to startDate",
        400,
      );
    }

    const todayUtc = toDateOnlyStr(new Date());
    if (startDateInput < todayUtc) {
      throw new AppError("startDate cannot be in the past", 400);
    }

    let dates;
    try {
      dates = enumerateDates(startDateInput, endDateInput);
    } catch (error) {
      if (
        error.message.includes(
          "endDate must be greater than or equal to startDate",
        )
      ) {
        throw new AppError(
          "endDate must be greater than or equal to startDate",
          400,
        );
      }
      if (error.message.includes("MAX_LEAVE_DAYS")) {
        throw new AppError(
          `Leave range cannot exceed ${MAX_LEAVE_DAYS} calendar days`,
          400,
        );
      }
      throw error;
    }

    return { startDate, endDate, dates };
  }

  async generateLeaveCode(organizationId, session) {
    const seqDoc = await Sequence.findOneAndUpdate(
      { key: `leaveCode:${organizationId}` },
      { $inc: { seq: 1 } },
      { returnDocument: 'after', upsert: true, session },
    );
    return `${LEAVE_CODE_PREFIX}${String(seqDoc.seq).padStart(4, "0")}`;
  }

  assertBranchScope(branchId) {
    if (!branchId) {
      throw new AppError("Branch scope is required for this operation", 400);
    }
  }

  async assertLeaveBranchVisibility(leave, branchId, organizationId = null) {
    if (!branchId || isObjectIdEqual(leave.branchId, branchId)) {
      return;
    }

    const staffId = normalizeId(leave.staffId);
    const orgId = organizationId ?? normalizeId(leave.organizationId);
    if (staffId && orgId && typeof this.staffBranchRepo.findOne === "function") {
      const assignment = await this.staffBranchRepo.findOne(
        { staffId, branchId, isActive: true },
        orgId,
      );
      if (assignment) {
        return;
      }
    }

    throw new AppError(
      "Access denied. Leave is not visible within your active branch scope.",
      403,
    );
  }

  assertManagePermission(permissions) {
    if (!permissions.includes(MANAGE_PERMISSION)) {
      throw new AppError(
        "Access denied. You do not have the required permissions.",
        403,
      );
    }
  }

  assertPendingStatus(leave, message) {
    if (leave.status !== "pending") {
      throw new AppError(message || "Invalid leave status transition", 400);
    }
  }

  assertNoImmutableFieldChanges(data) {
    const forbidden = IMMUTABLE_FIELDS.filter((field) => field in data);
    if (forbidden.length > 0) {
      throw new AppError(
        `Immutable fields cannot be updated: ${forbidden.join(", ")}`,
        400,
      );
    }
  }

  toLeaveDTO(leave) {
    return {
      id: normalizeId(leave._id),
      branchId: normalizeId(leave.branchId),
      branchName: leave.branchId?.name ?? null,
      staffId: normalizeId(leave.staffId),
      name: leave.staffId?.name ?? null,
      leaveCode: leave.leaveCode,
      leaveType: leave.leaveType,
      startDate: leave.startDate ? toDateOnlyStr(leave.startDate) : null,
      endDate: leave.endDate ? toDateOnlyStr(leave.endDate) : null,
      reason: leave.reason,
      status: leave.status,
      submittedBy: normalizeId(leave.submittedBy?.name) || normalizeId(leave.submittedBy),
      submittedFor: leave.submittedFor,
      reviewedBy: normalizeId(leave.reviewedBy),
      reviewedAt: normalizeDateTime(leave.reviewedAt),
      reviewNote: leave.reviewNote ?? null,
      cancelledBy: normalizeId(leave.cancelledBy?.name),
      cancelledAt: normalizeDateTime(leave.cancelledAt),
      cancelReason: leave.cancelReason ?? null,
      isPartialDay: Boolean(leave.isPartialDay),
      dayPart: leave.dayPart || null,
      startTime: leave.startTime || null,
      endTime: leave.endTime || null,
      startAt: normalizeDateTime(leave.startAt),
      endAt: normalizeDateTime(leave.endAt),
      createdAt: normalizeDateTime(leave.createdAt),
      updatedAt: normalizeDateTime(leave.updatedAt),
    };
  }
}
