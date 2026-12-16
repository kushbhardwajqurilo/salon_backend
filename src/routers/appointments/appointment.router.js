import express from "express";
import { authenticate } from "../../middleware/auth.js";
import { requireOrganizationScope, requireBranchScope, requireActiveBranch } from "../../middleware/branchScope.js";
import { requirePermission } from "../../middleware/rbac.js";
import { validate } from "../../middleware/validate.js";
import {
  createAppointmentSchema,
  appointmentBookingLookupSchema,
  updateAppointmentSchema,
  rescheduleAppointmentSchema,
  updateAppointmentStatusSchema,
  assignStaffSchema,
  cancelAppointmentSchema,
  triggerReminderSchema,
  requestConsumptionOtpSchema,
  completeAppointmentWithSubscriptionSchema,
  previewServiceModificationSchema,
  commitServiceModificationSchema,
  upsellSubscriptionSchema,
  upsellMembershipSchema,
} from "../../validation/appointments/appointment.validation.js";
import {
  createAppointment,
  listAppointments,
  getAppointmentById,
  updateAppointment,
  rescheduleAppointment,
  assignStaff,
  updateStatus,
  deleteAppointment,
  triggerReminder,
  requestConsumptionOTP,
  completeWithSubscription,
  previewServiceModification,
  commitServiceModification,
  upsellSubscription,
  upsellMembership,
} from "../../controllers/appointments/appointment.controller.js";
import { getAppointmentBookingLookup } from "../../controllers/appointments/appointmentBookingLookup.controller.js";
import {
  getStaffAvailability,
  getCalendarAvailability,
} from "../../controllers/availability/staffAvailability.controller.js";
import {
  getStaffAvailabilityQuerySchema,
  getCalendarAvailabilityQuerySchema,
} from "../../validation/availability/staffAvailability.validation.js";
import { asyncHandler } from "../../utils/errors.js";
import { AppError } from "../../utils/errors.js";

const router = express.Router();

const validateMutationBranch = asyncHandler(async (req, res, next) => {
  const branchId =
    req.body?.branchId ||
    req.headers["x-branch-id"] ||
    req.headers["X-Branch-Id"] ||
    req.branchId;

  if (!branchId || branchId === "all") {
    throw new AppError("Please select a Branch", 400);
  }

  // Populate req.body.branchId so validation schemas and controllers receive it consistently
  if (!req.body) req.body = {};
  req.body.branchId = branchId;

  // Verify branch access from req.user
  const { hasOrgWideAccess, branchAccess } = req.user;
  let isAuthorized = false;

  if (hasOrgWideAccess === true) {
    isAuthorized = true;
  } else {
    isAuthorized = (branchAccess || []).some(
      (b) => b.branchId.toString() === branchId.toString() && b.isActive
    );
  }

  if (!isAuthorized) {
    throw new AppError("Access denied. You do not have access to the target branch.", 403);
  }

  next();
});

// All routes require authentication & organization scope
router.use(authenticate);
router.use(requireOrganizationScope);

// READ Operations
router.get(
  "/booking-lookups/:kind",
  requireActiveBranch,
  validate(appointmentBookingLookupSchema),
  requirePermission(["appointments.create", "appointments.assign_staff"]),
  getAppointmentBookingLookup
);

router.get(
  "/availability/staff",
  validate(getStaffAvailabilityQuerySchema),
  requirePermission(["appointments.view", "appointments.create"]),
  getStaffAvailability
);

router.get(
  "/calendar/staff-availability",
  validate(getCalendarAvailabilityQuerySchema),
  requirePermission("appointments.view"),
  getCalendarAvailability
);

router.get(
  "/",
  requireBranchScope,
  requirePermission("appointments.view"),
  listAppointments
);

router.get(
  "/:id",
  requireBranchScope,
  requirePermission("appointments.view"),
  getAppointmentById
);

// MUTATION Operations (Require body.branchId authorization)
router.post(
  "/",
  validateMutationBranch,
  validate(createAppointmentSchema),
  requirePermission("appointments.create"),
  createAppointment
);

router.put(
  "/:id",
  validateMutationBranch,
  validate(updateAppointmentSchema),
  requirePermission("appointments.edit"),
  updateAppointment
);

router.patch(
  "/:id/reschedule",
  validate(rescheduleAppointmentSchema),
  validateMutationBranch,
  requirePermission("appointments.reschedule"),
  rescheduleAppointment
);

router.patch(
  "/:id/assign-staff",
  validate(assignStaffSchema),
  validateMutationBranch,
  requirePermission("appointments.assign_staff"),
  assignStaff
);

router.patch(
  "/:id/status",
  validate(updateAppointmentStatusSchema),
  validateMutationBranch,
  asyncHandler(async (req, res, next) => {
    // Dynamic permission check:
    // 1. status 'cancelled' requires appointments.cancel or update_status
    const basePermission = req.body.status === "cancelled" ? "appointments.cancel" : "appointments.update_status";
    
    // 2. forceEarlyStart requires dedicated appointments.force_early_start permission
    // 3. allowOverdueStaffOverride requires appointments.reschedule (or manager authorization)
    return requirePermission(basePermission)(req, res, async (err) => {
      if (err) return next(err);
      if (req.body.forceEarlyStart) {
        return requirePermission("appointments.force_early_start")(req, res, (forceErr) => {
          if (forceErr) return next(forceErr);
          if (req.body.allowOverdueStaffOverride) {
            return requirePermission("appointments.reschedule")(req, res, next);
          }
          next();
        });
      }
      if (req.body.allowOverdueStaffOverride) {
        return requirePermission("appointments.reschedule")(req, res, next);
      }
      next();
    });
  }),
  updateStatus
);

router.delete(
  "/:id",
  validateMutationBranch,
  validate(cancelAppointmentSchema),
  requirePermission("appointments.delete"),
  deleteAppointment
);

router.post(
  "/:id/reminder/trigger",
  validateMutationBranch,
  validate(triggerReminderSchema),
  requirePermission("appointments.reminders.send"),
  triggerReminder
);

// Subscription Entitlement Consumption Workflow
router.post(
  "/:id/request-consumption-otp",
  validateMutationBranch,
  validate(requestConsumptionOtpSchema),
  requirePermission("subscriptions.redeem"),
  requestConsumptionOTP
);

router.post(
  "/:id/complete-with-subscription",
  validateMutationBranch,
  validate(completeAppointmentWithSubscriptionSchema),
  requirePermission("appointments.update_status"),
  requirePermission("subscriptions.redeem"),
  completeWithSubscription
);

// Service Modification & Cascading Rescheduling Flow
router.post(
  "/:id/services/preview",
  validateMutationBranch,
  validate(previewServiceModificationSchema),
  requirePermission("appointments.edit"),
  previewServiceModification
);

router.post(
  "/:id/services/commit",
  validateMutationBranch,
  validate(commitServiceModificationSchema),
  requirePermission("appointments.edit"),
  commitServiceModification
);

// Mid-Appointment Subscription Upsell Flow
router.post(
  "/:id/upsell-subscription",
  validateMutationBranch,
  validate(upsellSubscriptionSchema),
  requirePermission("subscriptions.sell"),
  upsellSubscription
);

// Mid-Appointment Membership Upsell Flow
router.post(
  "/:id/upsell-membership",
  validateMutationBranch,
  validate(upsellMembershipSchema),
  requirePermission("memberships.sell"),
  upsellMembership
);

export default router;
