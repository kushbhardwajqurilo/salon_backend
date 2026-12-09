import { describe, expect, it, jest, beforeEach } from "@jest/globals";
import mongoose from "mongoose";
import { StaffService } from "../../services/staff/staff.service.js";
import { Staff } from "../../models/staff/staff.model.js";
import { Sequence } from "../../models/sequence/sequence.model.js";
import { User } from "../../models/users/user.model.js";
import {
  STAFF_LIST_CONTEXTS,
  resolveStaffIsServiceProvider,
  filterStaffByContext,
} from "../../utils/staffContext.js";

const createQueryMock = (resolvedValue) => {
  const query = {
    select: jest.fn().mockReturnThis(),
    populate: jest.fn().mockReturnThis(),
    session: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(resolvedValue),
    exec: jest.fn().mockResolvedValue(resolvedValue),
    then: (resolve, reject) => Promise.resolve(resolvedValue).then(resolve, reject),
  };
  return query;
};

describe("Context-Based Staff Classification & Filtering", () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  describe("resolveStaffIsServiceProvider", () => {
    it("identifies salon stylists, beauticians, therapists, and artists as service providers", () => {
      expect(resolveStaffIsServiceProvider({ designation: "Senior Hair Stylist & Colorist" })).toBe(true);
      expect(resolveStaffIsServiceProvider({ designation: "Master Makeup Artist & PMU Specialist" })).toBe(true);
      expect(resolveStaffIsServiceProvider({ designation: "Skin Aesthetician & Laser Therapist" })).toBe(true);
      expect(resolveStaffIsServiceProvider({ designation: "Nail Artist & Waxing Specialist" })).toBe(true);
      expect(resolveStaffIsServiceProvider({ designation: "Beautician" })).toBe(true);
    });

    it("excludes managers, receptionists, cashiers, admins, and support roles", () => {
      expect(resolveStaffIsServiceProvider({ designation: "Salon Manager" })).toBe(false);
      expect(resolveStaffIsServiceProvider({ designation: "Manager" })).toBe(false);
      expect(resolveStaffIsServiceProvider({ designation: "Receptionist" })).toBe(false);
      expect(resolveStaffIsServiceProvider({ designation: "Front Desk Executive" })).toBe(false);
      expect(resolveStaffIsServiceProvider({ designation: "Cashier" })).toBe(false);
      expect(resolveStaffIsServiceProvider({ designation: "Accountant" })).toBe(false);
    });

    it("falls back to linked User role when designation is generic", () => {
      expect(resolveStaffIsServiceProvider({ designation: "Staff" }, "manager")).toBe(false);
      expect(resolveStaffIsServiceProvider({ designation: "Associate" }, "receptionist")).toBe(false);
      expect(resolveStaffIsServiceProvider({ designation: "Staff" }, "stylist")).toBe(true);
    });

    it("honors explicit isServiceProvider boolean override above designation/role", () => {
      expect(
        resolveStaffIsServiceProvider({
          designation: "Salon Manager",
          isServiceProvider: true,
        }),
      ).toBe(true);
      expect(
        resolveStaffIsServiceProvider({
          designation: "Senior Stylist",
          isServiceProvider: false,
        }),
      ).toBe(false);
    });
  });

  describe("filterStaffByContext", () => {
    const sampleStaff = [
      { _id: "1", name: "Aarti", designation: "Senior Stylist" },
      { _id: "2", name: "Jane", designation: "Salon Manager" },
      { _id: "3", name: "Riya", designation: "Receptionist" },
      { _id: "4", name: "Vikram", designation: "Salon Manager", isServiceProvider: true },
    ];

    it("returns only service providers for appointment_calendar, appointment_booking, and service_execution", () => {
      for (const ctx of [
        STAFF_LIST_CONTEXTS.APPOINTMENT_CALENDAR,
        STAFF_LIST_CONTEXTS.APPOINTMENT_BOOKING,
        STAFF_LIST_CONTEXTS.SERVICE_EXECUTION,
      ]) {
        const filtered = filterStaffByContext(sampleStaff, ctx);
        expect(filtered.map((s) => s._id)).toEqual(["1", "4"]);
      }
    });

    it("returns all staff for sales_attribution and all contexts", () => {
      expect(filterStaffByContext(sampleStaff, STAFF_LIST_CONTEXTS.SALES_ATTRIBUTION)).toHaveLength(4);
      expect(filterStaffByContext(sampleStaff, STAFF_LIST_CONTEXTS.ALL)).toHaveLength(4);
      expect(filterStaffByContext(sampleStaff, undefined)).toHaveLength(4);
    });
  });

  describe("StaffService integration with context & service auto-assignment", () => {
    it("does NOT auto-assign salon services when creating a Manager", async () => {
      const staffService = new StaffService();
      staffService.auditLogService.createAuditLog = jest.fn().mockResolvedValue({});
      jest.spyOn(staffService, "runTransaction").mockImplementation(async (op) => await op({}));
      jest.spyOn(Sequence, "findOneAndUpdate").mockResolvedValue({ seq: 1 });
      jest.spyOn(Staff, "findOne").mockReturnValue(createQueryMock(null));
      jest.spyOn(staffService.staffRepo, "findByEmail").mockResolvedValue(null);
      jest.spyOn(staffService.staffRepo, "findByPhone").mockResolvedValue(null);

      const createSpy = jest.spyOn(staffService.staffRepo, "create").mockResolvedValue({
        _id: "mgr-1",
        name: "Jane Manager",
        designation: "Salon Manager",
        isServiceProvider: false,
        staffCode: "STF-0001",
      });

      const staffServiceInsertMany = jest.fn();
      jest.spyOn(mongoose, "model").mockImplementation((name) => {
        if (name === "StaffService") return { insertMany: staffServiceInsertMany };
        if (name === "Service") return { find: jest.fn().mockReturnValue(createQueryMock([{ _id: "svc-1" }])) };
        return {};
      });

      await staffService.createStaff(
        {
          name: "Jane Manager",
          email: "jane@salon.com",
          phone: "+919999999999",
          designation: "Salon Manager",
          joiningDate: new Date(),
        },
        "org-1",
        "actor-1",
      );

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({ isServiceProvider: false }),
        "org-1",
        "actor-1",
        expect.anything(),
      );
      expect(staffServiceInsertMany).not.toHaveBeenCalled();
    });

    it("filters and accurately paginates listStaff when context is appointment_booking", async () => {
      const staffService = new StaffService();
      const allDocs = [
        { _id: "s1", name: "Stylist A", designation: "Senior Stylist", userId: null },
        { _id: "s2", name: "Manager B", designation: "Salon Manager", userId: null },
        { _id: "s3", name: "Staff C", designation: "Associate", userId: "u-mgr" },
        { _id: "s4", name: "Beautician D", designation: "Beautician", userId: null },
      ];

      jest.spyOn(staffService.staffRepo, "find").mockResolvedValue({
        data: allDocs,
        meta: { total: 4, page: 1, limit: 10, totalPages: 1 },
      });
      jest.spyOn(staffService.staffBranchRepo, "find").mockResolvedValue({ data: [] });
      jest.spyOn(User, "find").mockReturnValue(
        createQueryMock([{ _id: "u-mgr", role: { name: "manager" } }]),
      );

      const res = await staffService.listStaff(
        { status: "active" },
        { page: 1, limit: 1, context: "appointment_booking" },
        "org-1",
      );

      expect(res.meta).toEqual({
        total: 2,
        page: 1,
        limit: 1,
        totalPages: 2,
      });
      expect(res.data).toHaveLength(1);
      expect(res.data[0].name).toBe("Stylist A");
      expect(res.data[0].isServiceProvider).toBe(true);
    });

    it("re-infers isServiceProvider in updateStaff when designation changes without explicit isServiceProvider", async () => {
      const staffService = new StaffService();
      staffService.auditLogService.createAuditLog = jest.fn().mockResolvedValue({});
      jest.spyOn(staffService, "runTransaction").mockImplementation(async (op) => await op({}));
      jest.spyOn(staffService.staffRepo, "findById").mockResolvedValue({
        _id: "s1",
        name: "Aarti",
        designation: "Senior Stylist",
        isServiceProvider: true,
        userId: null,
        status: "active",
      });
      const updateSpy = jest
        .spyOn(staffService.staffRepo, "updateById")
        .mockResolvedValue({
          _id: "s1",
          designation: "Salon Manager",
          isServiceProvider: false,
        });

      await staffService.updateStaff(
        "s1",
        { designation: "Salon Manager" },
        "org-1",
        "actor-1",
      );

      expect(updateSpy).toHaveBeenCalledWith(
        "s1",
        expect.objectContaining({
          designation: "Salon Manager",
          isServiceProvider: false,
        }),
        "org-1",
        "actor-1",
        expect.anything(),
      );
    });
  });
});
