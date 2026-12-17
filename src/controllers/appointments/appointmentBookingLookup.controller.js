import { AppointmentBookingLookupService } from "../../services/appointments/appointmentBookingLookup.service.js";
import { PERMISSION_ALIASES } from "../../config/permissions.js";
import { AppError, asyncHandler } from "../../utils/errors.js";
import { sendResponse } from "../../utils/response.js";

const lookupService = new AppointmentBookingLookupService();

export const getAppointmentBookingLookup = asyncHandler(async (req, res) => {
  const { kind } = req.params;
  const userPermissions = req.user?.permissions || [];
  const hasCreate = (PERMISSION_ALIASES["appointments.create"] || ["appointments.create"]).some(
    (perm) => userPermissions.includes(perm),
  );
  if (kind !== "staff" && !hasCreate) {
    throw new AppError("Access denied. You do not have permission to access this lookup.", 403);
  }
  const { branchId, search, customerId, customerGender } = req.query;
  let data;

  if (kind === "customers") {
    data = await lookupService.listCustomers({
      organizationId: req.organizationId,
      branchId,
      search,
      customerId,
    });
  } else if (kind === "services") {
    data = await lookupService.listServices({
      organizationId: req.organizationId,
      customerGender,
    });
  } else {
    const rawServiceIds = req.query.serviceIds || [];
    const normalizedServiceIds = Array.isArray(rawServiceIds)
      ? rawServiceIds
      : typeof rawServiceIds === "object" && rawServiceIds !== null
        ? Object.values(rawServiceIds)
        : [rawServiceIds];
    data = await lookupService.listStaff({
      organizationId: req.organizationId,
      branchId,
      serviceIds: normalizedServiceIds,
    });
  }

  return sendResponse(res, 200, "Appointment booking lookup retrieved", data);
});
