import { staffAvailabilityService } from "../../services/availability/staffAvailability.service.js";
import { StaffRoster } from "../../models/staff/staffRoster.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Staff } from "../../models/staff/staff.model.js";
import { StaffBranch } from "../../models/staff/staffBranch.model.js";
import { sendResponse } from "../../utils/response.js";
import { asyncHandler, AppError } from "../../utils/errors.js";
import { AuditLogService } from "../../services/audit/auditLog.service.js";
import { AUDIT_ACTIONS } from "../../models/audit/auditLog.model.js";
import { SettingsResolverService } from "../../services/settings/settingsResolver.service.js";
import {
  resolveEffectiveWeeklySchedule,
  ROSTER_SOURCES,
} from "../../utils/effectiveRoster.js";

const auditLogService = new AuditLogService();

/**
 * Parses serviceIds parameter from query (can be array or comma-separated string)
 */
const parseServiceIds = (param) => {
  if (!param) return [];
  if (Array.isArray(param)) return param.filter(Boolean);
  if (typeof param === "string") {
    return param
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
};

const stripStaffContactDetails = (result) => {
  const strip = (evaluation) => {
    if (!evaluation?.staff || typeof evaluation.staff !== "object")
      return evaluation;
    const { id, name, designation } = evaluation.staff;
    return { ...evaluation, staff: { id, name, designation } };
  };

  if (Array.isArray(result?.staff)) {
    return { ...result, staff: result.staff.map(strip) };
  }
  return strip(result);
};

const stripScheduleDetailsForCreateOnly = (result) => {
  const strip = (evaluation) => {
    if (!evaluation || typeof evaluation !== "object") return evaluation;
    return {
      staffId: evaluation.staffId,
      branchId: evaluation.branchId,
      date: evaluation.date,
      startAt: evaluation.startAt,
      endAt: evaluation.endAt,
      status: evaluation.status,
      isAvailable: evaluation.isAvailable,
      staff: evaluation.staff
        ? {
            id: evaluation.staff.id,
            name: evaluation.staff.name,
            designation: evaluation.staff.designation,
          }
        : null,
      branch: evaluation.branch
        ? {
            id: evaluation.branch.id,
            name: evaluation.branch.name,
          }
        : null,
    };
  };

  if (Array.isArray(result?.staff)) {
    return { ...result, staff: result.staff.map(strip) };
  }
  return strip(result);
};

/**
 * GET /api/v1/appointments/availability/staff
 * Lookup staff availability for appointment booking/rescheduling
 */
export const getStaffAvailability = asyncHandler(async (req, res) => {
  const {
    branchId: queryBranchId,
    date,
    startTime = "09:00",
    endTime,
    duration = 30,
    serviceIds,
    staffId,
    excludeAppointmentId,
  } = req.query;

  const branchId =
    queryBranchId ||
    req.headers["x-branch-id"] ||
    req.headers["X-Branch-Id"] ||
    req.branchId;

  const canViewAvailability = (req.user?.permissions || []).includes(
    "appointments.view",
  );

  if (!branchId || branchId === "all") {
    // If "all" and org-wide access, can find available staff across all branches
    if (!req.user?.hasOrgWideAccess) {
      throw new AppError(
        "Please select a specific Branch to check availability",
        400,
      );
    }
  } else {
    // Verify branch authorization
    const { hasOrgWideAccess, branchAccess } = req.user || {};
    const isAuthorized =
      hasOrgWideAccess === true ||
      (branchAccess || []).some(
        (b) => b.branchId.toString() === branchId.toString() && b.isActive,
      );
    if (!isAuthorized) {
      throw new AppError("Access denied to the specified branch", 403);
    }
  }

  const parsedServiceIds = parseServiceIds(serviceIds);

  if (staffId) {
    // Single staff evaluation
    const result = await staffAvailabilityService.checkStaffSlotAvailability({
      organizationId: req.organizationId,
      branchId,
      staffId,
      date,
      startTime,
      endTime,
      duration: Number(duration),
      serviceIds: parsedServiceIds,
      excludeAppointmentId,
    });

    const responseData = canViewAvailability
      ? stripStaffContactDetails(result)
      : stripScheduleDetailsForCreateOnly(stripStaffContactDetails(result));

    return sendResponse(res, 200, "Staff availability evaluated", responseData);
  }

  // Batch evaluation for all assigned staff in target branch
  const result = await staffAvailabilityService.findAvailableStaffForSlot({
    organizationId: req.organizationId,
    branchId,
    date,
    startTime,
    endTime,
    duration: Number(duration),
    serviceIds: parsedServiceIds,
    excludeAppointmentId,
  });

  const responseData = canViewAvailability
    ? stripStaffContactDetails(result)
    : stripScheduleDetailsForCreateOnly(stripStaffContactDetails(result));

  return sendResponse(
    res,
    200,
    "Available staff retrieved successfully",
    responseData,
  );
});

/**
 * GET /api/v1/appointments/calendar/staff-availability
 * Resource lane availability evaluation for calendar
 */
export const getCalendarAvailability = asyncHandler(async (req, res) => {
  const {
    branchId: queryBranchId,
    date,
    startDate,
    endDate,
    staffId,
  } = req.query;

  const branchId =
    queryBranchId ||
    req.headers["x-branch-id"] ||
    req.headers["X-Branch-Id"] ||
    req.branchId;

  // Authorization check
  if (branchId === "all" && req.user?.hasOrgWideAccess !== true) {
    throw new AppError(
      "Access denied. All-branches availability requires organization-wide branch access.",
      403,
    );
  }

  if (branchId && branchId !== "all") {
    const { hasOrgWideAccess, branchAccess } = req.user || {};
    const isAuthorized =
      hasOrgWideAccess === true ||
      (branchAccess || []).some(
        (b) => b.branchId.toString() === branchId.toString() && b.isActive,
      );
    if (!isAuthorized) {
      throw new AppError("Access denied to the specified branch", 403);
    }
  }

  const result = await staffAvailabilityService.getStaffCalendarAvailability({
    organizationId: req.organizationId,
    branchId: branchId === "all" ? null : branchId,
    date,
    startDate,
    endDate,
    staffId,
    hasOrgWideAccess: req.user?.hasOrgWideAccess === true,
  });

  return sendResponse(
    res,
    200,
    "Calendar staff availability retrieved",
    result,
  );
});

const resolveBranchRosterContext = async (organizationId, branchId) => {
  const branch = await Branch.findOne({ _id: branchId, organizationId }).lean();
  if (!branch) {
    throw new AppError("Branch not found", 404);
  }
  const settingsResolver = new SettingsResolverService();
  let effectiveSettings = null;
  try {
    effectiveSettings = await settingsResolver.resolveEffectiveSettings(
      organizationId,
      branchId,
    );
  } catch {
    effectiveSettings = null;
  }
  const weeklyOffMeta = effectiveSettings?.leaves?.weeklyOffDays;
  return {
    branch,
    weeklyOffDays: weeklyOffMeta?.value ?? null,
    isExplicitWeeklyOffSource:
      Boolean(weeklyOffMeta?.source) &&
      weeklyOffMeta.source !== "system_default",
  };
};

const buildRosterResponsePayload = ({ roster, branchContext }) => {
  const resolved = resolveEffectiveWeeklySchedule({
    roster: roster || null,
    branchOperatingHours: branchContext.branch?.operatingHours || null,
    weeklyOffDays: branchContext.weeklyOffDays,
    isExplicitWeeklyOffSource: branchContext.isExplicitWeeklyOffSource,
  });

  return {
    roster: roster || null,
    isCustomRoster: resolved.isCustomRoster,
    source: resolved.source,
    branchHoursConfigured: resolved.branchHoursConfigured,
    effectiveWeeklySchedule: resolved.effectiveWeeklySchedule,
    branchDefaultSchedule: resolved.branchDefaultSchedule,
  };
};

/**
 * GET /api/v1/staff/:id/roster
 * Retrieve a staff member's effective roster (custom override or inherited branch hours)
 */
export const getStaffRoster = asyncHandler(async (req, res) => {
  const { id: staffId } = req.params;
  const branchId =
    req.query.branchId ||
    req.headers["x-branch-id"] ||
    req.headers["X-Branch-Id"] ||
    req.branchId;

  if (!branchId || branchId === "all") {
    throw new AppError("Branch ID is required to retrieve roster", 400);
  }

  const [roster, branchContext] = await Promise.all([
    StaffRoster.findOne({
      organizationId: req.organizationId,
      staffId,
      branchId,
      isActive: true,
    }).lean(),
    resolveBranchRosterContext(req.organizationId, branchId),
  ]);

  const payload = buildRosterResponsePayload({ roster, branchContext });
  const message =
    payload.source === ROSTER_SOURCES.CUSTOM_ROSTER
      ? "Staff custom roster retrieved"
      : payload.source === ROSTER_SOURCES.BRANCH_HOURS
        ? "No custom roster configured (inheriting branch operating hours)"
        : "No custom roster or branch operating hours configured";

  return sendResponse(res, 200, message, payload);
});

/**
 * PUT /api/v1/staff/:id/roster
 * Create or update a staff member's roster/shift schedule
 */
export const updateStaffRoster = asyncHandler(async (req, res) => {
  const { id: staffId } = req.params;
  const { branchId, weeklySchedule, overrides, effectiveFrom, effectiveTo } =
    req.body;

  // Verify staff exists and belongs to org
  const staff = await Staff.findOne({
    _id: staffId,
    organizationId: req.organizationId,
    isDeleted: false,
  });
  if (!staff) {
    throw new AppError("Staff member not found", 404);
  }

  // Verify branch exists in org
  const branch = await Branch.findOne({
    _id: branchId,
    organizationId: req.organizationId,
  }).lean();
  if (!branch) {
    throw new AppError("Branch not found", 404);
  }

  // Verify staff assigned to branch
  const staffBranch = await StaffBranch.findOne({
    organizationId: req.organizationId,
    staffId,
    branchId,
    isActive: true,
  });
  if (!staffBranch) {
    throw new AppError("Staff member is not assigned to this branch", 400);
  }

  const setFields = {
    ...(weeklySchedule !== undefined ? { weeklySchedule } : {}),
    ...(overrides !== undefined ? { overrides } : {}),
    ...(effectiveFrom ? { effectiveFrom: new Date(effectiveFrom) } : {}),
    ...(effectiveTo !== undefined
      ? { effectiveTo: effectiveTo ? new Date(effectiveTo) : null }
      : {}),
  };

  const setOnInsertFields = {
    organizationId: req.organizationId,
    staffId,
    branchId,
    isActive: true,
  };

  // On initial insert without weeklySchedule (e.g. override-only update), store []
  // so the employee continues inheriting live branch hours for weekly days.
  if (weeklySchedule === undefined) {
    setOnInsertFields.weeklySchedule = [];
  }

  const roster = await StaffRoster.findOneAndUpdate(
    {
      organizationId: req.organizationId,
      staffId,
      branchId,
      isActive: true,
    },
    {
      $set: setFields,
      $setOnInsert: setOnInsertFields,
    },
    {
      upsert: true,
      returnDocument: "after",
      runValidators: true,
    },
  );

  void auditLogService
    .createAuditLog(
      {
        action: AUDIT_ACTIONS.STAFF_UPDATED,
        entityType: "StaffRoster",
        entityId: staffId,
        branchId,
        description: `Updated roster for staff ${staffId}`,
        metadata: { rosterUpdated: true, branchId, effectiveFrom, effectiveTo },
      },
      req.organizationId,
      req.user.id,
    )
    .catch(() => {});

  return sendResponse(res, 200, "Staff roster updated successfully", roster);
});

/**
 * DELETE /api/v1/staff/:id/roster
 * Soft-deactivates the staff member's custom roster at a branch so they revert
 * to dynamically inheriting the branch's operating hours from Settings.
 */
export const resetStaffRoster = asyncHandler(async (req, res) => {
  const { id: staffId } = req.params;
  const branchId =
    req.query.branchId ||
    req.headers["x-branch-id"] ||
    req.headers["X-Branch-Id"] ||
    req.branchId;

  if (!branchId || branchId === "all") {
    throw new AppError("Branch ID is required to reset roster", 400);
  }

  const staff = await Staff.findOne({
    _id: staffId,
    organizationId: req.organizationId,
    isDeleted: false,
  });
  if (!staff) {
    throw new AppError("Staff member not found", 404);
  }

  const branchContext = await resolveBranchRosterContext(
    req.organizationId,
    branchId,
  );

  const deactivated = await StaffRoster.findOneAndUpdate(
    {
      organizationId: req.organizationId,
      staffId,
      branchId,
      isActive: true,
    },
    {
      $set: { isActive: false },
    },
    { returnDocument: "after" },
  ).lean();

  if (deactivated) {
    void auditLogService
      .createAuditLog(
        {
          action: AUDIT_ACTIONS.STAFF_UPDATED,
          entityType: "StaffRoster",
          entityId: staffId,
          branchId,
          description: `Reset custom roster for staff ${staffId} to branch operating hours`,
          metadata: {
            rosterResetToBranchDefault: true,
            deactivatedRosterId: deactivated._id?.toString(),
            branchId,
          },
        },
        req.organizationId,
        req.user.id,
      )
      .catch(() => {});
  }

  const payload = buildRosterResponsePayload({ roster: null, branchContext });
  return sendResponse(
    res,
    200,
    deactivated
      ? "Custom roster cleared. Staff now inherits branch operating hours."
      : "Staff is already inheriting branch operating hours.",
    payload,
  );
});
