import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import mongoose from "mongoose";
import {
  ROSTER_SOURCES,
  buildWeeklyScheduleFromBranchHours,
  doesSlotFitShifts,
  getDayOfWeekFromDateStr,
  isRosterActiveForDate,
  normalizeShifts,
  normalizeWeeklySchedule,
  parseTimeToMinutes,
  resolveEffectiveScheduleForDate,
  resolveEffectiveWeeklySchedule,
} from "../../utils/effectiveRoster.js";
import {
  resetStaffRosterSchema,
  updateStaffRosterSchema,
} from "../../validation/availability/staffAvailability.validation.js";
import { resolveStaffCutoffForDay } from "../../jobs/autoMarkAbsent.job.js";
import {
  getStaffRoster,
  resetStaffRoster,
  updateStaffRoster,
} from "../../controllers/availability/staffAvailability.controller.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Staff } from "../../models/staff/staff.model.js";
import { StaffBranch } from "../../models/staff/staffBranch.model.js";
import { StaffRoster } from "../../models/staff/staffRoster.model.js";
import { SettingsResolverService } from "../../services/settings/settingsResolver.service.js";
import { AuditLogService } from "../../services/audit/auditLog.service.js";
import {
  AVAILABILITY_STATUS,
  REASON_CODES,
  StaffAvailabilityService,
} from "../../services/availability/staffAvailability.service.js";
import { CalendarResolverService } from "../../services/holidays/calendarResolver.service.js";
import { Leave } from "../../models/leaves/leave.model.js";
import { Appointment } from "../../models/appointments/appointment.model.js";

describe("effectiveRoster utility", () => {
  it("never fabricates hardcoded hours when branch operatingHours are unconfigured", () => {
    expect(buildWeeklyScheduleFromBranchHours(null)).toEqual({
      isConfigured: false,
      weeklySchedule: null,
    });
    expect(buildWeeklyScheduleFromBranchHours({})).toEqual({
      isConfigured: false,
      weeklySchedule: null,
    });

    const weekly = resolveEffectiveWeeklySchedule({
      roster: null,
      branchOperatingHours: null,
    });
    expect(weekly).toEqual({
      source: ROSTER_SOURCES.UNCONFIGURED,
      isCustomRoster: false,
      isConfigured: false,
      effectiveWeeklySchedule: [],
      branchDefaultSchedule: null,
      branchHoursConfigured: false,
    });

    const daily = resolveEffectiveScheduleForDate({
      roster: null,
      branchOperatingHours: null,
      dateStr: "2026-12-14",
    });
    expect(daily.source).toBe(ROSTER_SOURCES.UNCONFIGURED);
    expect(daily.isConfigured).toBe(false);
    expect(daily.startTime).toBeNull();
    expect(daily.endTime).toBeNull();
    expect(daily.shifts).toEqual([]);
  });

  it("supports legacy numeric keys, Mongoose Maps, and canonical weekday keys", () => {
    const legacyMap = new Map([
      ["0", { isOpen: false, openTime: null, closeTime: null }],
      ["1", { isOpen: true, openTime: "10:30", closeTime: "19:30" }],
    ]);

    const result = buildWeeklyScheduleFromBranchHours(legacyMap);
    expect(result.isConfigured).toBe(true);
    expect(result.weeklySchedule).toHaveLength(7);
    expect(result.weeklySchedule[0]).toEqual({
      dayOfWeek: 0,
      isWorkingDay: false,
      shifts: [],
    });
    expect(result.weeklySchedule[1]).toEqual({
      dayOfWeek: 1,
      isWorkingDay: true,
      shifts: [{ startTime: "10:30", endTime: "19:30" }],
    });
    // Missing day on a configured schedule is explicitly closed
    expect(result.weeklySchedule[2]).toEqual({
      dayOfWeek: 2,
      isWorkingDay: false,
      shifts: [],
    });
  });

  it("respects weeklyOffDays precedence consistently with CalendarResolverService", () => {
    const hours = {
      sunday: { isOpen: true, openTime: "10:00", closeTime: "18:00" },
      monday: { isOpen: true, openTime: "10:00", closeTime: "20:00" },
      tuesday: { isOpen: true, openTime: "10:00", closeTime: "20:00" },
    };

    // System default [0] does NOT override an explicitly open Sunday in branch operatingHours
    const withSystemDefault = buildWeeklyScheduleFromBranchHours(hours, {
      weeklyOffDays: [0],
      isExplicitWeeklyOffSource: false,
    });
    expect(withSystemDefault.weeklySchedule[0].isWorkingDay).toBe(true);

    // Explicit branch/org weeklyOffDays [2] closes Tuesday even if operatingHours says open
    const withExplicit = buildWeeklyScheduleFromBranchHours(hours, {
      weeklyOffDays: [2],
      isExplicitWeeklyOffSource: true,
    });
    expect(withExplicit.weeklySchedule[0].isWorkingDay).toBe(true);
    expect(withExplicit.weeklySchedule[2].isWorkingDay).toBe(false);
    expect(withExplicit.weeklySchedule[2].shifts).toEqual([]);
  });

  it("enforces malformed shift filtering and boundary-safe doesSlotFitShifts", () => {
    expect(parseTimeToMinutes("09:00")).toBe(540);
    expect(parseTimeToMinutes("24:00")).toBeNull();
    expect(
      normalizeShifts([
        { startTime: "16:00", endTime: "20:00" },
        { startTime: "20:00", endTime: "09:00" }, // invalid
        { startTime: "12:00", endTime: "12:00" }, // zero-length
        { startTime: "09:00", endTime: "13:00" },
      ]),
    ).toEqual([
      { startTime: "09:00", endTime: "13:00" },
      { startTime: "16:00", endTime: "20:00" },
    ]);

    const split = [
      { startTime: "09:00", endTime: "13:00" },
      { startTime: "16:00", endTime: "20:00" },
    ];
    expect(doesSlotFitShifts(540, 600, split)).toBe(true); // 09:00-10:00
    expect(doesSlotFitShifts(720, 780, split)).toBe(true); // 12:00-13:00 exact end
    expect(doesSlotFitShifts(750, 810, split)).toBe(false); // 12:30-13:30 overflows
    expect(doesSlotFitShifts(780, 960, split)).toBe(false); // 13:00-16:00 gap
    expect(doesSlotFitShifts(960, 1200, split)).toBe(true); // 16:00-20:00
    expect(doesSlotFitShifts(1170, 1230, split)).toBe(false); // 19:30-20:30 overflows
    expect(doesSlotFitShifts(540, 600, [])).toBe(true); // empty shifts = unrestricted
    expect(doesSlotFitShifts(600, 600, split)).toBe(false); // zero duration
  });

  it("applies full precedence: closure/holiday > date_override > special_working_day > custom_roster > branch_hours", () => {
    const branchHours = {
      monday: { isOpen: true, openTime: "09:00", closeTime: "20:00" },
      sunday: { isOpen: false, openTime: null, closeTime: null },
    };
    const mondayDate = "2026-12-14"; // Monday
    const sundayDate = "2026-12-20"; // Sunday
    expect(getDayOfWeekFromDateStr(mondayDate)).toBe(1);
    expect(getDayOfWeekFromDateStr(sundayDate)).toBe(0);

    const customRoster = {
      isActive: true,
      weeklySchedule: [
        {
          dayOfWeek: 1,
          isWorkingDay: true,
          shifts: [{ startTime: "11:00", endTime: "19:00" }],
        },
      ],
      overrides: [
        {
          date: mondayDate,
          isWorkingDay: false,
          reason: "Personal training",
          shifts: [],
        },
      ],
    };

    // 1. Branch closure beats date override and custom roster
    const closure = resolveEffectiveScheduleForDate({
      roster: customRoster,
      branchOperatingHours: branchHours,
      dateStr: mondayDate,
      calendarDay: {
        status: "branch_closure",
        event: { name: "Renovation" },
      },
    });
    expect(closure.source).toBe(ROSTER_SOURCES.BRANCH_CLOSURE);
    expect(closure.isWorkingDay).toBe(false);
    expect(closure.isBranchClosed).toBe(true);

    // 2. Holiday beats custom roster
    const holiday = resolveEffectiveScheduleForDate({
      roster: customRoster,
      branchOperatingHours: branchHours,
      dateStr: mondayDate,
      calendarDay: { status: "holiday", event: { name: "Festival" } },
    });
    expect(holiday.source).toBe(ROSTER_SOURCES.HOLIDAY);
    expect(holiday.isWorkingDay).toBe(false);
    expect(holiday.isBranchClosed).toBe(true);

    // 3. Date override beats custom weekly schedule
    const override = resolveEffectiveScheduleForDate({
      roster: customRoster,
      branchOperatingHours: branchHours,
      dateStr: mondayDate,
    });
    expect(override.source).toBe(ROSTER_SOURCES.DATE_OVERRIDE);
    expect(override.isWorkingDay).toBe(false);
    expect(override.reason).toBe("Personal training");

    // 4. Special working day with override hours applies to inherited staff
    const special = resolveEffectiveScheduleForDate({
      roster: null,
      branchOperatingHours: branchHours,
      dateStr: sundayDate,
      calendarDay: {
        status: "special_working_day",
        operatingHoursOverride: {
          isOpen: true,
          openTime: "10:00",
          closeTime: "15:00",
        },
      },
    });
    expect(special.source).toBe(ROSTER_SOURCES.SPECIAL_WORKING_DAY);
    expect(special.isWorkingDay).toBe(true);
    expect(special.startTime).toBe("10:00");
    expect(special.endTime).toBe("15:00");

    // 5. Normal Monday without override uses custom roster
    const customOnly = resolveEffectiveScheduleForDate({
      roster: { ...customRoster, overrides: [] },
      branchOperatingHours: branchHours,
      dateStr: mondayDate,
    });
    expect(customOnly.source).toBe(ROSTER_SOURCES.CUSTOM_ROSTER);
    expect(customOnly.startTime).toBe("11:00");
    expect(customOnly.endTime).toBe("19:00");

    // 6. Normal Monday with no roster inherits branch hours
    const inherited = resolveEffectiveScheduleForDate({
      roster: null,
      branchOperatingHours: branchHours,
      dateStr: mondayDate,
    });
    expect(inherited.source).toBe(ROSTER_SOURCES.BRANCH_HOURS);
    expect(inherited.isCustomRoster).toBe(false);
    expect(inherited.startTime).toBe("09:00");
    expect(inherited.endTime).toBe("20:00");
  });

  it("supports override-only rosters (empty weeklySchedule) while still inheriting live branch hours", () => {
    const branchHours = {
      monday: { isOpen: true, openTime: "10:00", closeTime: "18:00" },
      tuesday: { isOpen: true, openTime: "10:00", closeTime: "18:00" },
    };
    const overrideOnlyRoster = {
      isActive: true,
      weeklySchedule: [],
      overrides: [
        {
          date: "2026-12-14",
          isWorkingDay: true,
          reason: "Extended event",
          shifts: [{ startTime: "08:00", endTime: "21:00" }],
        },
      ],
    };

    const monday = resolveEffectiveScheduleForDate({
      roster: overrideOnlyRoster,
      branchOperatingHours: branchHours,
      dateStr: "2026-12-14",
    });
    expect(monday.source).toBe(ROSTER_SOURCES.DATE_OVERRIDE);
    expect(monday.startTime).toBe("08:00");
    expect(monday.endTime).toBe("21:00");

    // Tuesday has no override -> dynamically inherits branch hours!
    const tuesday = resolveEffectiveScheduleForDate({
      roster: overrideOnlyRoster,
      branchOperatingHours: branchHours,
      dateStr: "2026-12-15",
    });
    expect(tuesday.source).toBe(ROSTER_SOURCES.BRANCH_HOURS);
    expect(tuesday.startTime).toBe("10:00");
    expect(tuesday.endTime).toBe("18:00");

    const weekly = resolveEffectiveWeeklySchedule({
      roster: overrideOnlyRoster,
      branchOperatingHours: branchHours,
    });
    expect(weekly.isCustomRoster).toBe(false);
    expect(weekly.source).toBe(ROSTER_SOURCES.BRANCH_HOURS);
  });

  it("ignores inactive or expired rosters and honors optional enforceEffectiveFrom", () => {
    const inactive = { isActive: false, effectiveTo: null };
    expect(isRosterActiveForDate(inactive, "2026-12-14")).toBe(false);

    const expired = {
      isActive: true,
      effectiveFrom: "2026-11-01",
      effectiveTo: "2026-12-10",
    };
    expect(isRosterActiveForDate(expired, "2026-12-10")).toBe(true);
    expect(isRosterActiveForDate(expired, "2026-12-11")).toBe(false);
    expect(isRosterActiveForDate(expired, "2026-10-31")).toBe(true);
    expect(
      isRosterActiveForDate(expired, "2026-10-31", {
        enforceEffectiveFrom: true,
      }),
    ).toBe(false);

    // Normalized weekly schedule fills missing weekdays as off
    const normalized = normalizeWeeklySchedule([
      {
        dayOfWeek: 1,
        isWorkingDay: true,
        shifts: [{ startTime: "10:00", endTime: "18:00" }],
      },
    ]);
    expect(normalized).toHaveLength(7);
    expect(normalized[0].isWorkingDay).toBe(false);
    expect(normalized[1].isWorkingDay).toBe(true);
  });

  it("handles malformed open branch entry (missing times) as unconfigured", () => {
    const badHours = {
      monday: { isOpen: true, openTime: null, closeTime: null },
    };
    const resolved = resolveEffectiveScheduleForDate({
      roster: null,
      branchOperatingHours: badHours,
      dateStr: "2026-12-14",
    });
    expect(resolved.source).toBe(ROSTER_SOURCES.UNCONFIGURED);
    expect(resolved.isConfigured).toBe(false);
  });
});

describe("updateStaffRosterSchema & resetStaffRosterSchema validation", () => {
  const validBranchId = new mongoose.Types.ObjectId().toString();

  it("accepts adjacent non-overlapping split shifts and valid overrides", () => {
    const parsed = updateStaffRosterSchema.safeParse({
      body: {
        branchId: validBranchId,
        effectiveFrom: "2026-12-01T00:00:00.000Z",
        effectiveTo: "2026-12-31T00:00:00.000Z",
        weeklySchedule: [
          {
            dayOfWeek: 1,
            isWorkingDay: true,
            shifts: [
              { startTime: "09:00", endTime: "13:00" },
              { startTime: "13:00", endTime: "17:00" },
            ],
          },
        ],
        overrides: [
          {
            date: "2026-12-25",
            isWorkingDay: false,
            reason: "Holiday",
            shifts: [],
          },
        ],
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects overlapping shifts, reversed times, duplicates, and inverted effective window", () => {
    // Overlapping shifts
    expect(
      updateStaffRosterSchema.safeParse({
        body: {
          branchId: validBranchId,
          weeklySchedule: [
            {
              dayOfWeek: 1,
              isWorkingDay: true,
              shifts: [
                { startTime: "09:00", endTime: "14:00" },
                { startTime: "13:00", endTime: "18:00" },
              ],
            },
          ],
        },
      }).success,
    ).toBe(false);

    // startTime >= endTime
    expect(
      updateStaffRosterSchema.safeParse({
        body: {
          branchId: validBranchId,
          weeklySchedule: [
            {
              dayOfWeek: 1,
              isWorkingDay: true,
              shifts: [{ startTime: "18:00", endTime: "09:00" }],
            },
          ],
        },
      }).success,
    ).toBe(false);

    // Duplicate dayOfWeek
    expect(
      updateStaffRosterSchema.safeParse({
        body: {
          branchId: validBranchId,
          weeklySchedule: [
            { dayOfWeek: 1, isWorkingDay: false, shifts: [] },
            { dayOfWeek: 1, isWorkingDay: true, shifts: [] },
          ],
        },
      }).success,
    ).toBe(false);

    // Duplicate override date
    expect(
      updateStaffRosterSchema.safeParse({
        body: {
          branchId: validBranchId,
          overrides: [
            { date: "2026-12-25", isWorkingDay: false, shifts: [] },
            { date: "2026-12-25", isWorkingDay: true, shifts: [] },
          ],
        },
      }).success,
    ).toBe(false);

    // effectiveFrom > effectiveTo
    expect(
      updateStaffRosterSchema.safeParse({
        body: {
          branchId: validBranchId,
          effectiveFrom: "2026-12-31T00:00:00.000Z",
          effectiveTo: "2026-12-01T00:00:00.000Z",
        },
      }).success,
    ).toBe(false);

    // resetStaffRosterSchema rejects invalid ObjectId
    expect(
      resetStaffRosterSchema.safeParse({
        query: { branchId: "not-an-object-id" },
      }).success,
    ).toBe(false);
  });
});

describe("autoMarkAbsent resolveStaffCutoffForDay", () => {
  const branch = {
    operatingHours: {
      monday: { isOpen: true, openTime: "09:00", closeTime: "20:00" },
    },
  };

  it("inherits branch closeTime + graceMinutes when no custom roster exists", async () => {
    const res = await resolveStaffCutoffForDay({
      roster: null,
      branch,
      dateStr: "2026-12-14",
      dayIndex: 1,
      graceMinutes: 15,
      branchFallbackCutoffMinutes: 1215,
    });
    expect(res).toEqual({
      shouldEvaluate: true,
      cutoffMinutes: 20 * 60 + 15,
      source: ROSTER_SOURCES.BRANCH_HOURS,
    });
  });

  it("skips staff with custom weekly off or date override off day", async () => {
    const resWeeklyOff = await resolveStaffCutoffForDay({
      roster: {
        isActive: true,
        weeklySchedule: [{ dayOfWeek: 1, isWorkingDay: false, shifts: [] }],
      },
      branch,
      dateStr: "2026-12-14",
      dayIndex: 1,
      graceMinutes: 15,
      branchFallbackCutoffMinutes: 1215,
    });
    expect(resWeeklyOff.shouldEvaluate).toBe(false);

    const resOverrideOff = await resolveStaffCutoffForDay({
      roster: {
        isActive: true,
        weeklySchedule: [],
        overrides: [{ date: "2026-12-14", isWorkingDay: false, shifts: [] }],
      },
      branch,
      dateStr: "2026-12-14",
      dayIndex: 1,
      graceMinutes: 15,
      branchFallbackCutoffMinutes: 1215,
    });
    expect(resOverrideOff.shouldEvaluate).toBe(false);
  });

  it("uses custom shift endTime + graceMinutes for late-shift employees", async () => {
    const res = await resolveStaffCutoffForDay({
      roster: {
        isActive: true,
        weeklySchedule: [
          {
            dayOfWeek: 1,
            isWorkingDay: true,
            shifts: [{ startTime: "13:00", endTime: "22:00" }],
          },
        ],
      },
      branch,
      dateStr: "2026-12-14",
      dayIndex: 1,
      graceMinutes: 10,
      branchFallbackCutoffMinutes: 1215,
    });
    expect(res).toEqual({
      shouldEvaluate: true,
      cutoffMinutes: 22 * 60 + 10,
      source: ROSTER_SOURCES.CUSTOM_ROSTER,
    });
  });
});

describe("Staff roster controllers (GET / PUT / DELETE)", () => {
  const orgId = new mongoose.Types.ObjectId();
  const branchId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();

  const makeRes = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  const waitFlush = () => new Promise((r) => setImmediate(r));

  beforeEach(() => {
    jest.restoreAllMocks();
    jest
      .spyOn(SettingsResolverService.prototype, "resolveEffectiveSettings")
      .mockResolvedValue({
        leaves: {
          weeklyOffDays: { value: [0], source: "system_default" },
        },
      });
    jest
      .spyOn(AuditLogService.prototype, "createAuditLog")
      .mockResolvedValue(null);
  });

  it("GET /staff/:id/roster returns inherited branch hours when no custom roster exists", async () => {
    jest.spyOn(StaffRoster, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(Branch, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: branchId,
        organizationId: orgId,
        operatingHours: {
          monday: { isOpen: true, openTime: "10:30", closeTime: "19:30" },
          sunday: { isOpen: false, openTime: null, closeTime: null },
        },
      }),
    });

    const req = {
      params: { id: staffId.toString() },
      query: { branchId: branchId.toString() },
      headers: {},
      organizationId: orgId,
      user: { id: userId },
    };
    const res = makeRes();

    getStaffRoster(req, res, (err) => {
      throw err;
    });
    await waitFlush();

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.data.roster).toBeNull();
    expect(body.data.isCustomRoster).toBe(false);
    expect(body.data.source).toBe(ROSTER_SOURCES.BRANCH_HOURS);
    expect(body.data.branchHoursConfigured).toBe(true);
    expect(body.data.effectiveWeeklySchedule[1]).toEqual({
      dayOfWeek: 1,
      isWorkingDay: true,
      shifts: [{ startTime: "10:30", endTime: "19:30" }],
    });
    expect(body.data.branchDefaultSchedule[0]).toEqual({
      dayOfWeek: 0,
      isWorkingDay: false,
      shifts: [],
    });
  });

  it("GET /staff/:id/roster returns 404 when branch does not belong to organization", async () => {
    jest.spyOn(StaffRoster, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(Branch, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });

    const req = {
      params: { id: staffId.toString() },
      query: { branchId: branchId.toString() },
      headers: {},
      organizationId: orgId,
      user: { id: userId },
    };
    const res = makeRes();
    let capturedErr = null;
    getStaffRoster(req, res, (err) => {
      capturedErr = err;
    });
    await waitFlush();

    expect(capturedErr).toBeTruthy();
    expect(capturedErr.statusCode).toBe(404);
  });

  it("PUT /staff/:id/roster override-only insert sets weeklySchedule=[] on insert", async () => {
    jest.spyOn(Staff, "findOne").mockResolvedValue({ _id: staffId });
    jest.spyOn(Branch, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: branchId }),
    });
    jest.spyOn(StaffBranch, "findOne").mockResolvedValue({ isActive: true });
    const updateSpy = jest
      .spyOn(StaffRoster, "findOneAndUpdate")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), weeklySchedule: [] });

    const req = {
      params: { id: staffId.toString() },
      body: {
        branchId: branchId.toString(),
        overrides: [{ date: "2026-12-25", isWorkingDay: false, shifts: [] }],
      },
      organizationId: orgId,
      user: { id: userId },
    };
    const res = makeRes();

    updateStaffRoster(req, res, (err) => {
      throw err;
    });
    await waitFlush();

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const updateDoc = updateSpy.mock.calls[0][1];
    expect(updateDoc.$setOnInsert.weeklySchedule).toEqual([]);
    expect(updateDoc.$set.weeklySchedule).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("DELETE /staff/:id/roster soft-deactivates custom roster and returns branch default schedule", async () => {
    jest.spyOn(Staff, "findOne").mockResolvedValue({ _id: staffId });
    jest.spyOn(Branch, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: branchId,
        operatingHours: {
          monday: { isOpen: true, openTime: "09:30", closeTime: "18:30" },
        },
      }),
    });
    const deactivateSpy = jest
      .spyOn(StaffRoster, "findOneAndUpdate")
      .mockReturnValue({
        lean: jest
          .fn()
          .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), isActive: false }),
      });

    const req = {
      params: { id: staffId.toString() },
      query: { branchId: branchId.toString() },
      headers: {},
      organizationId: orgId,
      user: { id: userId },
    };
    const res = makeRes();

    resetStaffRoster(req, res, (err) => {
      throw err;
    });
    await waitFlush();

    expect(deactivateSpy).toHaveBeenCalledWith(
      {
        organizationId: orgId,
        staffId: staffId.toString(),
        branchId: branchId.toString(),
        isActive: true,
      },
      { $set: { isActive: false } },
      { returnDocument: "after" },
    );
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.data.isCustomRoster).toBe(false);
    expect(body.data.source).toBe(ROSTER_SOURCES.BRANCH_HOURS);
    expect(body.data.effectiveWeeklySchedule[1].shifts).toEqual([
      { startTime: "09:30", endTime: "18:30" },
    ]);
  });
});

describe("StaffAvailabilityService branch-hours fallback integration", () => {
  const orgId = new mongoose.Types.ObjectId();
  const branchId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  const service = new StaffAvailabilityService();

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(Staff, "findOne").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest
        .fn()
        .mockResolvedValue({ _id: staffId, name: "Asha", status: "active" }),
    });
    jest.spyOn(StaffBranch, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({ isActive: true }),
    });
    jest.spyOn(StaffRoster, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(Leave, "find").mockReturnValue({
      lean: jest.fn().mockResolvedValue([]),
    });
    jest.spyOn(Appointment, "find").mockReturnValue({
      lean: jest.fn().mockResolvedValue([]),
    });
    jest
      .spyOn(CalendarResolverService.prototype, "resolveCalendarRange")
      .mockResolvedValue({
        days: [{ date: "2027-01-04", status: "working_day", isWorkingDay: true }],
      });
    jest
      .spyOn(SettingsResolverService.prototype, "resolveEffectiveSettings")
      .mockResolvedValue({
        leaves: { weeklyOffDays: { value: [0], source: "system_default" } },
      });
  });

  it("blocks booking extending past branch closing time when inheriting branch hours", async () => {
    jest.spyOn(Branch, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: branchId,
        organizationId: orgId,
        isActive: true,
        timezone: "Asia/Kolkata",
        operatingHours: {
          monday: { isOpen: true, openTime: "09:00", closeTime: "20:00" },
        },
      }),
    });

    // 2027-01-04 is Monday: 19:30-20:30 overflows 20:00 close
    const res = await service.checkStaffSlotAvailability({
      organizationId: orgId,
      branchId,
      staffId,
      date: "2027-01-04",
      startTime: "19:30",
      endTime: "20:30",
    });

    expect(res.status).toBe(AVAILABILITY_STATUS.UNAVAILABLE);
    expect(res.reasons).toContain(REASON_CODES.STAFF_NOT_SCHEDULED);
    expect(res.warnings).not.toContain(REASON_CODES.NO_ROSTER_CONFIGURED);
  });

  it("warns NO_ROSTER_CONFIGURED only when neither custom roster nor branch hours are configured", async () => {
    jest.spyOn(Branch, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: branchId,
        organizationId: orgId,
        isActive: true,
        timezone: "Asia/Kolkata",
        operatingHours: null,
      }),
    });

    const res = await service.checkStaffSlotAvailability({
      organizationId: orgId,
      branchId,
      staffId,
      date: "2027-01-04",
      startTime: "11:00",
      endTime: "12:00",
    });

    expect(res.status).toBe(AVAILABILITY_STATUS.AVAILABLE);
    expect(res.warnings).toContain(REASON_CODES.NO_ROSTER_CONFIGURED);
  });
});
