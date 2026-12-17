import { AppointmentService } from "../../services/appointments/appointment.service.js";
import { Customer } from "../../models/customers/customer.model.js";
import { sendResponse } from "../../utils/response.js";
import { asyncHandler } from "../../utils/errors.js";

const appointmentService = new AppointmentService();

export const createAppointment = asyncHandler(async (req, res) => {
  const appointment = await appointmentService.createAppointment(
    req.body,
    req.organizationId,
    req.user?._id || null,
  );
  return sendResponse(
    res,
    201,
    "Appointment created successfully",
    appointment,
  );
});

export const listAppointments = asyncHandler(async (req, res) => {
  const {
    page,
    limit,
    sortBy,
    sortOrder,
    status,
    search,
    customerName,
    customerId,
    staffId,
    serviceId,
    date,
    startDate,
    endDate,
  } = req.query;

  const filter = {};
  if (status) filter.status = status;
  if (customerId) filter.customerId = customerId;
  if (staffId) filter.staffId = staffId;
  if (serviceId) filter["services.serviceId"] = serviceId;
  if (date) {
    filter.appointmentDate = date;
  } else if (startDate && endDate) {
    if (startDate === endDate) {
      filter.appointmentDate = startDate;
    } else {
      filter.appointmentDate = { $gte: startDate, $lte: endDate };
    }
  } else if (startDate) {
    filter.appointmentDate = { $gte: startDate };
  } else if (endDate) {
    filter.appointmentDate = { $lte: endDate };
  }

  // Filter by customer name if provided
  const searchName = customerName || search;
  if (searchName) {
    const matchingCustomers = await Customer.find({
      organizationId: req.organizationId,
      name: { $regex: searchName, $options: "i" },
      isDeleted: false,
    }).select("_id");

    const matchedCustomerIds = matchingCustomers.map((c) => c._id);

    if (customerName) {
      // Direct customerName filter: matches any customer with this name
      if (filter.customerId) {
        // If customerId was also provided, ensure it is among the matched customer IDs
        filter.customerId = matchedCustomerIds.some(
          (id) => id.toString() === filter.customerId.toString(),
        )
          ? filter.customerId
          : { $in: [] };
      } else {
        filter.customerId = { $in: matchedCustomerIds };
      }
    } else if (search) {
      // Generic search: matches appointmentCode OR customer name
      filter.$or = [
        { appointmentCode: { $regex: search, $options: "i" } },
        { customerId: { $in: matchedCustomerIds } },
      ];
    }
  }

  const branchId = req.branchId || null;
  const result = await appointmentService.listAppointments(
    filter,
    { page, limit, sortBy, sortOrder },
    req.organizationId,
    branchId,
  );

  return sendResponse(
    res,
    200,
    "Appointments retrieved successfully",
    result.data,
    result.pagination,
  );
});

export const getAppointmentById = asyncHandler(async (req, res) => {
  const appointment = await appointmentService.getAppointmentById(
    req.params.id,
    req.organizationId,
  );
  return sendResponse(
    res,
    200,
    "Appointment retrieved successfully",
    appointment,
  );
});

export const updateAppointment = asyncHandler(async (req, res) => {
  const appointment = await appointmentService.updateAppointment(
    req.params.id,
    req.body,
    req.organizationId,
    req.user?._id || null,
  );
  return sendResponse(
    res,
    200,
    "Appointment updated successfully",
    appointment,
  );
});

export const rescheduleAppointment = asyncHandler(async (req, res) => {
  const appointment = await appointmentService.rescheduleAppointment(
    req.params.id,
    req.body,
    req.organizationId,
    req.user?.id,
  );
  return sendResponse(
    res,
    200,
    "Appointment rescheduled successfully",
    appointment,
  );
});

export const assignStaff = asyncHandler(async (req, res) => {
  const appointment = await appointmentService.assignStaff(
    req.params.id,
    req.body,
    req.organizationId,
    req.user?.id,
  );
  return sendResponse(res, 200, "Staff assigned successfully", appointment);
});

export const updateStatus = asyncHandler(async (req, res) => {
  const appointment = await appointmentService.updateStatus(
    req.params.id,
    req.body,
    req.organizationId,
    req.user.id,
  );
  return sendResponse(
    res,
    200,
    "Appointment status updated successfully",
    appointment,
  );
});

export const deleteAppointment = asyncHandler(async (req, res) => {
  const { branchId } = req.body;
  await appointmentService.deleteAppointment(
    req.params.id,
    branchId,
    req.organizationId,
    req.user?._id || null,
  );
  return sendResponse(res, 200, "Appointment deleted successfully");
});

export const triggerReminder = asyncHandler(async (req, res) => {
  const { branchId } = req.body;
  const appointment = await appointmentService.triggerReminder(
    req.params.id,
    branchId,
    req.organizationId,
    req.user?._id || null,
  );
  return sendResponse(
    res,
    200,
    "Reminder dispatched successfully",
    appointment,
  );
});

export const requestConsumptionOTP = asyncHandler(async (req, res) => {
  const branchId =
    req.branchId || req.body.branchId || req.headers["x-branch-id"];
  const result = await appointmentService.requestConsumptionOTP(
    req.params.id,
    branchId,
    req.organizationId,
    req.user?.id || req.user?._id,
  );
  return sendResponse(res, 200, result.message, result.data);
});

export const completeWithSubscription = asyncHandler(async (req, res) => {
  const appointment = await appointmentService.completeWithSubscription(
    req.params.id,
    req.body,
    req.organizationId,
    req.user?.id || req.user?._id,
    req.user,
  );
  return sendResponse(
    res,
    200,
    "Appointment completed and subscription entitlement consumed successfully",
    appointment,
  );
});

export const previewServiceModification = asyncHandler(async (req, res) => {
  const result = await appointmentService.previewServiceModification(
    req.params.id,
    req.body,
    req.organizationId,
  );
  return sendResponse(
    res,
    200,
    "Service modification proposal and cascade schedule preview generated",
    result,
  );
});

export const commitServiceModification = asyncHandler(async (req, res) => {
  const result = await appointmentService.commitServiceModification(
    req.params.id,
    req.body,
    req.organizationId,
    req.user?.id || req.user?._id,
  );
  return sendResponse(res, 200, result.message, {
    initiatingAppointment: result.initiatingAppointment,
    shiftedAppointments: result.shiftedAppointments,
  });
});

export const upsellSubscription = asyncHandler(async (req, res) => {
  const branchId =
    req.body?.branchId || req.branchId || req.headers["x-branch-id"];
  const result = await appointmentService.upsellSubscription(
    req.params.id,
    req.body,
    req.organizationId,
    branchId,
    req.user?.id || req.user?._id,
  );
  return sendResponse(
    res,
    201,
    "Subscription upsold successfully during appointment",
    result,
  );
});

export const upsellMembership = asyncHandler(async (req, res) => {
  const branchId =
    req.body?.branchId || req.branchId || req.headers["x-branch-id"];
  const result = await appointmentService.upsellMembership(
    req.params.id,
    req.body,
    req.organizationId,
    branchId,
    req.user?.id || req.user?._id,
  );
  return sendResponse(
    res,
    201,
    "Membership upsold successfully during appointment",
    result,
  );
});
