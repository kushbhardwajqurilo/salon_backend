import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import mongoose from "mongoose";
import {
  resolveBranchCalendarDay,
  isWorkingDay,
  resolveCutoffMinutes,
} from "../../jobs/autoMarkAbsent.job.js";
import { CalendarResolverService } from "../../services/holidays/calendarResolver.service.js";
import { LeaveEntitlementService } from "../../services/leavePolicies/leaveEntitlement.service.js";
import { AppointmentService } from "../../services/appointments/appointment.service.js";
import { REASON_CODES } from "../../services/availability/staffAvailability.service.js";
import { AuditLogService } from "../../services/audit/auditLog.service.js";
import { HolidayCalendarService } from "../../services/holidays/holidayCalendar.service.js";
import {
  createHoliday as createHolidayCtrl,
  updateHoliday as updateHolidayCtrl,
  deleteHoliday as deleteHolidayCtrl,
} from "../../controllers/holidays/holiday.controller.js";

describe("Holiday & Operational Calendar Cross-Module Integrations", () => {
  const orgId = new mongoose.Types.ObjectId();
  const branchId = new mongoose.Types.ObjectId();
  const branch = {
    _id: branchId,
    organizationId: orgId,
    timezone: "Asia/Kolkata",
    operatingHours: {
      sunday: { isOpen: false, openTime: null, closeTime: null },
      monday: { isOpen: true, openTime: "09:00", closeTime: "19:00" },
      tuesday: { isOpen: true, openTime: "09:00", closeTime: "19:00" },
      wednesday: { isOpen: true, openTime: "09:00", closeTime: "19:00" },
      thursday: { isOpen: true, openTime: "09:00", closeTime: "19:00" },
      friday: { isOpen: true, openTime: "09:00", closeTime: "19:00" },
      saturday: { isOpen: true, openTime: "09:00", closeTime: "19:00" },
    },
  };
  const orgSettings = {
    defaults: {
      defaultWeeklyOffDays: [0],
      autoMarkAbsentAfterCutoff: true,
      attendanceGraceMinutes: 15,
    },
  };

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  describe("autoMarkAbsent.job.js holiday & special working day awareness", () => {
    const resolver = new CalendarResolverService();

    it.each(["public_holiday", "org_holiday", "branch_holiday", "branch_closure"])(
      "skips auto-mark-absent on %s",
      async (eventType) => {
        const entryBranchId =
          eventType === "branch_holiday" || eventType === "branch_closure"
            ? branchId
            : null;
        const holidayRepo = {
          findOverlappingForRange: jest.fn().mockResolvedValue([
            {
              _id: new mongoose.Types.ObjectId(),
              branchId: entryBranchId,
              date: "2026-12-25",
              endDate: "2026-12-25",
              eventType,
              name: `Test ${eventType}`,
              isPaid: true,
              isWorkingDay: false,
              isActive: true,
            },
          ]),
        };

        const working = await isWorkingDay(
          resolver,
          orgId,
          branch,
          orgSettings,
          null,
          "2026-12-25",
          holidayRepo,
        );
        expect(holidayRepo.findOverlappingForRange).toHaveBeenCalledWith(
          orgId,
          branchId,
          "2026-12-25",
          "2026-12-25",
        );
        expect(working).toBe(false);
      },
    );

    it("skips auto-mark-absent across multi-day holiday ranges", async () => {
      const holidayRepo = {
        findOverlappingForRange: jest.fn().mockResolvedValue([
          {
            _id: new mongoose.Types.ObjectId(),
            branchId,
            date: "2026-12-24",
            endDate: "2026-12-26",
            eventType: "branch_closure",
            name: "Renovation",
            isWorkingDay: false,
            isActive: true,
          },
        ]),
      };

      const working = await isWorkingDay(
        resolver,
        orgId,
        branch,
        orgSettings,
        null,
        "2026-12-25",
        holidayRepo,
      );
      expect(working).toBe(false);
    });

    it("ignores inactive holiday entries", async () => {
      const holidayRepo = {
        findOverlappingForRange: jest.fn().mockResolvedValue([
          {
            _id: new mongoose.Types.ObjectId(),
            branchId: null,
            date: "2026-12-25",
            eventType: "public_holiday",
            name: "Cancelled Holiday",
            isWorkingDay: false,
            isActive: false,
          },
        ]),
      };

      const working = await isWorkingDay(
        resolver,
        orgId,
        branch,
        orgSettings,
        null,
        "2026-12-25",
        holidayRepo,
      );
      expect(working).toBe(true);
    });

    it("treats special_working_day on Sunday as working and uses override closeTime for cutoff", async () => {
      // 2026-11-29 is Sunday (normally closed)
      const holidayRepo = {
        findOverlappingForRange: jest.fn().mockResolvedValue([
          {
            _id: new mongoose.Types.ObjectId(),
            branchId,
            date: "2026-11-29",
            eventType: "special_working_day",
            name: "Festive Sunday",
            isWorkingDay: true,
            isActive: true,
            operatingHoursOverride: {
              isOpen: true,
              openTime: "10:00",
              closeTime: "17:00",
            },
          },
        ]),
      };

      const resolvedDay = await resolveBranchCalendarDay(
        resolver,
        orgId,
        branch,
        orgSettings,
        null,
        "2026-11-29",
        holidayRepo,
      );
      expect(resolvedDay.status).toBe("special_working_day");
      expect(resolvedDay.isWorkingDay).toBe(true);

      const cutoff = await resolveCutoffMinutes({
        organizationId: orgId,
        branch,
        branchSettings: null,
        orgSettings,
        dateStr: "2026-11-29",
        dayIndex: 0,
        resolvedDay,
      });
      // 17:00 (1020) + 15 min grace = 1035
      expect(cutoff).toEqual({ enabled: true, cutoffMinutes: 1035 });
    });
  });

  describe("AppointmentService.validateBranchCalendar", () => {
    const aptService = new AppointmentService();

    it("rejects unassigned bookings on holidays with 400 BRANCH_CLOSED and event name", async () => {
      jest
        .spyOn(CalendarResolverService.prototype, "resolveCalendarRange")
        .mockResolvedValue({
          days: [
            {
              date: "2026-12-25",
              status: "holiday",
              isWorkingDay: false,
              event: { name: "Christmas" },
            },
          ],
        });

      await expect(
        aptService.validateBranchCalendar(
          orgId,
          branchId,
          "2026-12-25",
          "11:00",
          branch,
        ),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining("Christmas"),
        errors: expect.objectContaining({
          code: REASON_CODES.BRANCH_CLOSED,
        }),
      });
    });

    it("still rejects holidays even when allowAfterHours is true", async () => {
      jest
        .spyOn(CalendarResolverService.prototype, "resolveCalendarRange")
        .mockResolvedValue({
          days: [
            {
              date: "2026-12-25",
              status: "branch_closure",
              isWorkingDay: false,
              event: { name: "Maintenance" },
            },
          ],
        });

      await expect(
        aptService.validateBranchCalendar(
          orgId,
          branchId,
          "2026-12-25",
          "11:00",
          branch,
          { allowAfterHours: true },
        ),
      ).rejects.toMatchObject({
        statusCode: 400,
        errors: expect.objectContaining({ code: REASON_CODES.BRANCH_CLOSED }),
      });
    });

    it("enforces operatingHoursOverride on special_working_day unless allowAfterHours is set", async () => {
      jest
        .spyOn(CalendarResolverService.prototype, "resolveCalendarRange")
        .mockResolvedValue({
          days: [
            {
              date: "2026-11-29",
              status: "special_working_day",
              isWorkingDay: true,
              operatingHoursOverride: {
                isOpen: true,
                openTime: "10:00",
                closeTime: "16:00",
              },
            },
          ],
        });

      await expect(
        aptService.validateBranchCalendar(
          orgId,
          branchId,
          "2026-11-29",
          "11:00",
          branch,
        ),
      ).resolves.toBeUndefined();

      await expect(
        aptService.validateBranchCalendar(
          orgId,
          branchId,
          "2026-11-29",
          "17:30",
          branch,
        ),
      ).rejects.toMatchObject({
        statusCode: 400,
        errors: expect.objectContaining({ code: REASON_CODES.BRANCH_CLOSED }),
      });

      await expect(
        aptService.validateBranchCalendar(
          orgId,
          branchId,
          "2026-11-29",
          "17:30",
          branch,
          { allowAfterHours: true },
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe("LeaveEntitlementService.calculateChargeableDaysFromCalendar", () => {
    const entitlement = new LeaveEntitlementService();

    it("excludes branch_closure always, holiday/weekly_off per policy, and charges special_working_day", () => {
      const dates = ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"];
      const resolvedDays = [
        { date: "2026-11-01", status: "weekly_off" },
        { date: "2026-11-02", status: "holiday" },
        { date: "2026-11-03", status: "branch_closure" },
        { date: "2026-11-04", status: "special_working_day" },
        { date: "2026-11-05", status: "working_day" },
      ];

      const excluded = entitlement.calculateChargeableDaysFromCalendar({
        dates,
        isPartialDay: false,
        policy: { excludeHolidays: true, excludeWeeklyOffs: true },
        resolvedDays,
      });
      expect(excluded.chargeableDays).toBe(2);
      expect(excluded.breakdown.map((b) => b.reason)).toEqual([
        "weekly_off_excluded",
        "holiday_excluded",
        "branch_closure",
        "chargeable",
        "chargeable",
      ]);

      const included = entitlement.calculateChargeableDaysFromCalendar({
        dates,
        isPartialDay: false,
        policy: { excludeHolidays: false, excludeWeeklyOffs: false },
        resolvedDays,
      });
      // branch_closure is still excluded even when flags are false
      expect(included.chargeableDays).toBe(4);
    });
  });

  describe("holiday.controller.js does not duplicate service audit logs", () => {
    const makeRes = () => ({
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    });
    const next = jest.fn();

    it("does not emit controller-level audit logs on create/update/delete", async () => {
      const auditSpy = jest
        .spyOn(AuditLogService.prototype, "createAuditLog")
        .mockResolvedValue({});
      jest
        .spyOn(HolidayCalendarService.prototype, "createHoliday")
        .mockResolvedValue({ holiday: { id: "h1" }, conflicts: { count: 0 } });
      jest
        .spyOn(HolidayCalendarService.prototype, "updateHoliday")
        .mockResolvedValue({ holiday: { id: "h1" }, conflicts: { count: 0 } });
      jest
        .spyOn(HolidayCalendarService.prototype, "deleteHoliday")
        .mockResolvedValue({ id: "h1", isActive: false });

      const req = {
        organizationId: orgId,
        params: { id: "h1" },
        body: { name: "Diwali" },
        user: { id: new mongoose.Types.ObjectId(), hasOrgWideAccess: true },
      };

      await createHolidayCtrl(req, makeRes(), next);
      await updateHolidayCtrl(req, makeRes(), next);
      await deleteHolidayCtrl(req, makeRes(), next);

      expect(auditSpy).not.toHaveBeenCalled();
    });
  });
});
