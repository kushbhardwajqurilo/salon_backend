import { Customer } from "../../models/customers/customer.model.js";
import { Service } from "../../models/services/service.model.js";
import { ServiceCategory } from "../../models/services/serviceCategory.model.js";
import { StaffService as StaffServiceModel } from "../../models/staff/staffService.model.js";
import { StaffService as StaffDirectoryService } from "../staff/staff.service.js";

const staffDirectoryService = new StaffDirectoryService();

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class AppointmentBookingLookupService {
  async listCustomers({ organizationId, branchId, search, customerId }) {
    const filter = {
      organizationId,
      status: "active",
      isDeleted: false,
      $or: [{ homeBranchId: branchId }, { visitedBranchIds: branchId }],
    };

    if (customerId) {
      filter._id = customerId;
    } else if (search) {
      const searchRegex = new RegExp(escapeRegex(search), "i");
      filter.$and = [
        { $or: [{ homeBranchId: branchId }, { visitedBranchIds: branchId }] },
        { $or: [{ name: searchRegex }, { phone: searchRegex }] },
      ];
      delete filter.$or;
    }

    const customers = await Customer.find(filter)
      .select("_id name phone gender homeBranchId status")
      .sort({ name: 1, _id: 1 })
      .limit(customerId ? 1 : 20)
      .lean();

    return customers.map((customer) => ({
      id: customer._id.toString(),
      name: customer.name,
      phone: customer.phone,
      gender: customer.gender,
      homeBranchId: customer.homeBranchId?.toString(),
      status: customer.status,
    }));
  }

  async listServices({ organizationId, customerGender }) {
    const filter = { organizationId, status: "active", isDeleted: false };
    if (customerGender === "male") {
      filter.gender = { $in: ["male", "unisex"] };
    } else if (customerGender === "female") {
      filter.gender = { $in: ["female", "unisex"] };
    }

    const [services, categories] = await Promise.all([
      Service.find(filter)
        .select("_id name categoryId duration pricing.basePrice gender status displayOrder organizationId")
        .populate({
          path: "categoryId",
          match: { organizationId, isDeleted: false, status: "active" },
          select: "name",
        })
        .sort({ displayOrder: 1, name: 1 })
        .lean(),
      ServiceCategory.find({
        organizationId,
        status: "active",
        isDeleted: false,
      })
        .select("_id name displayOrder")
        .sort({ displayOrder: 1, name: 1 })
        .lean(),
    ]);

    return {
      services: services.map((service) => ({
        _id: service._id.toString(),
        name: service.name,
        categoryId: service.categoryId
          ? {
              _id: service.categoryId._id.toString(),
              name: service.categoryId.name,
            }
          : null,
        duration: service.duration,
        pricing: { basePrice: service.pricing.basePrice },
        gender: service.gender,
        status: service.status,
        displayOrder: service.displayOrder,
        organizationId: service.organizationId.toString(),
      })),
      categories: categories.map((category) => ({
        _id: category._id.toString(),
        name: category.name,
        displayOrder: category.displayOrder,
      })),
    };
  }

  async listStaff({ organizationId, branchId, serviceIds }) {
    const result = await staffDirectoryService.listStaff(
      { status: "active" },
      { limit: 100, context: "appointment_booking", branchId },
      organizationId,
    );
    const staff = result?.data || [];
    if (staff.length === 0) return [];

    const staffIds = staff.map((member) => member._id);
    const assignmentQuery = {
      organizationId,
      staffId: { $in: staffIds },
      isActive: true,
    };
    if (Array.isArray(serviceIds) && serviceIds.length > 0) {
      assignmentQuery.serviceId = { $in: serviceIds };
    }
    const assignments = await StaffServiceModel.find(assignmentQuery)
      .select("staffId serviceId")
      .lean();

    const serviceIdsByStaff = new Map();
    for (const assignment of assignments) {
      const staffId = assignment.staffId.toString();
      const assigned = serviceIdsByStaff.get(staffId) || [];
      assigned.push(assignment.serviceId.toString());
      serviceIdsByStaff.set(staffId, assigned);
    }

    return staff.map((member) => ({
      id: member._id.toString(),
      name: member.name,
      designation: member.designation,
      status: member.status,
      isServiceProvider: member.isServiceProvider === true,
      serviceIds: serviceIdsByStaff.get(member._id.toString()) || [],
    }));
  }
}
