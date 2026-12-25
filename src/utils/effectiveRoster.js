/**
 * Shared Effective Staff Roster Resolver
 *
 * Single source of truth for resolving an employee's effective schedule from:
 *   1. Calendar events (holiday, branch_closure, special_working_day)
 *   2. Explicit staff date override (StaffRoster.overrides)
 *   3. Custom staff weekly schedule (StaffRoster.weeklySchedule)
 *   4. Branch operating hours (Branch.operatingHours + resolved weeklyOffDays)
 *   5. Unconfigured (never fabricates hardcoded 09:00-20:00 hours)
 *
 * All functions are pure and side-effect free so availability, attendance,
 * calendar views, auto-mark-absent jobs, and roster APIs share identical rules.
 */

import {
  getOperatingHoursForDay,
  isValidTimeHHmm,
  normalizeOperatingHours,
} from "./operatingHours.js";

export const ROSTER_SOURCES = Object.freeze({
  DATE_OVERRIDE: "date_override",
  CUSTOM_ROSTER: "custom_roster",
  SPECIAL_WORKING_DAY: "special_working_day",
  BRANCH_HOURS: "branch_hours",
  HOLIDAY: "holiday",
  BRANCH_CLOSURE: "branch_closure",
  UNCONFIGURED: "unconfigured",
});

/**
 * Converts "HH:mm" to minutes since midnight (0..1439). Returns null if invalid.
 */
export function parseTimeToMinutes(timeStr) {
  if (!isValidTimeHHmm(timeStr)) return null;
  const [h, m] = timeStr.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Filters and chronologically sorts valid shift intervals where startTime < endTime.
 */
export function normalizeShifts(shifts) {
  if (!Array.isArray(shifts) || shifts.length === 0) return [];
  return shifts
    .filter(
      (s) =>
        s &&
        isValidTimeHHmm(s.startTime) &&
        isValidTimeHHmm(s.endTime) &&
        s.startTime < s.endTime,
    )
    .map((s) => ({
      startTime: s.startTime,
      endTime: s.endTime,
    }))
    .sort((a, b) => a.startTime.localeCompare(b.startTime));
}

/**
 * Checks whether a candidate interval [slotStartMin, slotEndMin) fits completely
 * within at least one configured shift interval.
 * Empty shift list returns true (no shift window restriction when day is working).
 */
export function doesSlotFitShifts(slotStartMin, slotEndMin, shifts) {
  const validShifts = normalizeShifts(shifts);
  if (validShifts.length === 0) return true;
  if (
    !Number.isFinite(slotStartMin) ||
    !Number.isFinite(slotEndMin) ||
    slotStartMin >= slotEndMin
  ) {
    return false;
  }
  return validShifts.some((shift) => {
    const startMin = parseTimeToMinutes(shift.startTime);
    const endMin = parseTimeToMinutes(shift.endTime);
    return (
      startMin !== null &&
      endMin !== null &&
      slotStartMin >= startMin &&
      slotEndMin <= endMin
    );
  });
}

/**
 * Extracts "YYYY-MM-DD" from a Date/ISO string in UTC (or YYYY-MM-DD directly).
 */
function toDateOnlyString(value) {
  if (!value) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * Returns true if the roster document is active and not expired for dateStr.
 * Note: effectiveFrom is intentionally not used to hide older dates unless
 * `options.enforceEffectiveFrom` is true, because legacy rosters defaulted
 * effectiveFrom to Date.now() on creation.
 */
export function isRosterActiveForDate(roster, dateStr, options = {}) {
  if (!roster || roster.isActive === false) return false;
  if (!dateStr) return true;

  if (options.enforceEffectiveFrom && roster.effectiveFrom) {
    const fromStr = toDateOnlyString(roster.effectiveFrom);
    if (fromStr && dateStr < fromStr) return false;
  }

  if (roster.effectiveTo) {
    const toStr = toDateOnlyString(roster.effectiveTo);
    if (toStr && dateStr > toStr) return false;
  }

  return true;
}

/**
 * Computes dayOfWeek (0 = Sunday .. 6 = Saturday) from a local "YYYY-MM-DD" string
 * using noon UTC to avoid DST / local timezone boundary shifts.
 */
export function getDayOfWeekFromDateStr(dateStr) {
  return new Date(`${dateStr}T12:00:00.000Z`).getUTCDay();
}

/**
 * Checks whether a weekday is closed under resolved weeklyOffDays using the same
 * backward-compatibility rule as CalendarResolverService:
 * - If weeklyOffDays comes from an explicit org/branch setting, honor it.
 * - If weeklyOffDays is only the system_default ([0]) and branch operatingHours
 *   explicitly marks that day as open, honor branch operatingHours instead.
 */
function isWeeklyOffDayForBranch(
  dayOfWeek,
  dayHours,
  weeklyOffDays,
  isExplicitWeeklyOffSource,
) {
  if (!Array.isArray(weeklyOffDays) || !weeklyOffDays.includes(dayOfWeek)) {
    return false;
  }
  const isBranchHoursExplicitlyOpen = Boolean(
    dayHours?.isConfigured && dayHours?.isOpen === true,
  );
  return isExplicitWeeklyOffSource || !isBranchHoursExplicitlyOpen;
}

/**
 * Builds a canonical 7-day weekly schedule (dayOfWeek 0..6) from Branch.operatingHours.
 * Returns { isConfigured: false, weeklySchedule: null } when branch hours are not set.
 */
export function buildWeeklyScheduleFromBranchHours(
  branchOperatingHours,
  options = {},
) {
  const { weeklyOffDays = null, isExplicitWeeklyOffSource = false } = options;
  const { isConfigured, schedule } =
    normalizeOperatingHours(branchOperatingHours);

  if (!isConfigured || !schedule) {
    return { isConfigured: false, weeklySchedule: null };
  }

  const weeklySchedule = [];
  for (let dayOfWeek = 0; dayOfWeek <= 6; dayOfWeek++) {
    const dayHours = getOperatingHoursForDay(branchOperatingHours, dayOfWeek);
    const closedByWeeklyOff = isWeeklyOffDayForBranch(
      dayOfWeek,
      dayHours,
      weeklyOffDays,
      isExplicitWeeklyOffSource,
    );

    const hasValidWindow =
      dayHours.isOpen === true &&
      isValidTimeHHmm(dayHours.openTime) &&
      isValidTimeHHmm(dayHours.closeTime) &&
      dayHours.openTime < dayHours.closeTime;

    if (closedByWeeklyOff || !hasValidWindow) {
      weeklySchedule.push({
        dayOfWeek,
        isWorkingDay: false,
        shifts: [],
      });
    } else {
      weeklySchedule.push({
        dayOfWeek,
        isWorkingDay: true,
        shifts: [{ startTime: dayHours.openTime, endTime: dayHours.closeTime }],
      });
    }
  }

  return { isConfigured: true, weeklySchedule };
}

/**
 * Normalizes a custom roster weeklySchedule to canonical 7-day form (0..6).
 * Missing weekdays default to non-working.
 */
export function normalizeWeeklySchedule(weeklySchedule) {
  const byDay = new Map();
  if (Array.isArray(weeklySchedule)) {
    for (const entry of weeklySchedule) {
      if (
        entry &&
        Number.isInteger(entry.dayOfWeek) &&
        entry.dayOfWeek >= 0 &&
        entry.dayOfWeek <= 6
      ) {
        byDay.set(entry.dayOfWeek, entry);
      }
    }
  }

  const normalized = [];
  for (let dayOfWeek = 0; dayOfWeek <= 6; dayOfWeek++) {
    const entry = byDay.get(dayOfWeek);
    if (!entry || entry.isWorkingDay === false) {
      normalized.push({ dayOfWeek, isWorkingDay: false, shifts: [] });
      continue;
    }
    normalized.push({
      dayOfWeek,
      isWorkingDay: true,
      shifts: normalizeShifts(entry.shifts),
    });
  }
  return normalized;
}

/**
 * Resolves the effective weekly schedule for an employee at a branch (used by Roster API & UI).
 */
export function resolveEffectiveWeeklySchedule({
  roster = null,
  branchOperatingHours = null,
  weeklyOffDays = null,
  isExplicitWeeklyOffSource = false,
}) {
  const branchDefault = buildWeeklyScheduleFromBranchHours(
    branchOperatingHours,
    { weeklyOffDays, isExplicitWeeklyOffSource },
  );

  const hasActiveCustomWeekly =
    roster &&
    roster.isActive !== false &&
    Array.isArray(roster.weeklySchedule) &&
    roster.weeklySchedule.length > 0;

  if (hasActiveCustomWeekly) {
    return {
      source: ROSTER_SOURCES.CUSTOM_ROSTER,
      isCustomRoster: true,
      isConfigured: true,
      effectiveWeeklySchedule: normalizeWeeklySchedule(roster.weeklySchedule),
      branchDefaultSchedule: branchDefault.weeklySchedule,
      branchHoursConfigured: branchDefault.isConfigured,
    };
  }

  if (branchDefault.isConfigured) {
    return {
      source: ROSTER_SOURCES.BRANCH_HOURS,
      isCustomRoster: false,
      isConfigured: true,
      effectiveWeeklySchedule: branchDefault.weeklySchedule,
      branchDefaultSchedule: branchDefault.weeklySchedule,
      branchHoursConfigured: true,
    };
  }

  return {
    source: ROSTER_SOURCES.UNCONFIGURED,
    isCustomRoster: false,
    isConfigured: false,
    effectiveWeeklySchedule: [],
    branchDefaultSchedule: null,
    branchHoursConfigured: false,
  };
}

/**
 * Resolves an employee's effective schedule for a single local business date ("YYYY-MM-DD").
 *
 * Precedence:
 *   1. Calendar holiday / branch_closure -> closed
 *   2. Active StaffRoster date override for dateStr
 *   3. Calendar special_working_day with explicit operatingHoursOverride
 *   4. Active StaffRoster custom weeklySchedule for dayOfWeek
 *   5. Calendar weekly_off (for staff without custom roster/override)
 *   6. Branch.operatingHours for dayOfWeek (respecting explicit weeklyOffDays)
 *   7. Unconfigured (isConfigured: false, shifts: [], startTime: null, endTime: null)
 */
export function resolveEffectiveScheduleForDate({
  roster = null,
  branchOperatingHours = null,
  dateStr,
  dayOfWeek = null,
  calendarDay = null,
  weeklyOffDays = null,
  isExplicitWeeklyOffSource = false,
  enforceEffectiveFrom = false,
}) {
  const resolvedDow =
    typeof dayOfWeek === "number" && dayOfWeek >= 0 && dayOfWeek <= 6
      ? dayOfWeek
      : getDayOfWeekFromDateStr(dateStr);

  const activeRoster = isRosterActiveForDate(roster, dateStr, {
    enforceEffectiveFrom,
  })
    ? roster
    : null;

  // 1. Branch closure / holiday closes the branch for everyone
  if (
    calendarDay &&
    (calendarDay.status === "branch_closure" ||
      calendarDay.status === "holiday")
  ) {
    return {
      date: dateStr,
      dayOfWeek: resolvedDow,
      source:
        calendarDay.status === "branch_closure"
          ? ROSTER_SOURCES.BRANCH_CLOSURE
          : ROSTER_SOURCES.HOLIDAY,
      isWorkingDay: false,
      isBranchClosed: true,
      isCustomRoster: Boolean(activeRoster),
      isConfigured: true,
      shifts: [],
      startTime: null,
      endTime: null,
      reason: calendarDay.event?.name || null,
    };
  }

  // 2. Staff date-specific override
  const dateOverride = activeRoster
    ? (activeRoster.overrides || []).find((o) => o && o.date === dateStr)
    : null;
  if (dateOverride) {
    const validShifts = normalizeShifts(dateOverride.shifts);
    return {
      date: dateStr,
      dayOfWeek: resolvedDow,
      source: ROSTER_SOURCES.DATE_OVERRIDE,
      isWorkingDay: Boolean(dateOverride.isWorkingDay),
      isBranchClosed: false,
      isCustomRoster: true,
      isConfigured: true,
      shifts: dateOverride.isWorkingDay ? validShifts : [],
      startTime:
        dateOverride.isWorkingDay && validShifts.length > 0
          ? validShifts[0].startTime
          : null,
      endTime:
        dateOverride.isWorkingDay && validShifts.length > 0
          ? validShifts[validShifts.length - 1].endTime
          : null,
      reason: dateOverride.reason || null,
    };
  }

  // 3. Calendar special_working_day with explicit operating hours override
  const isSpecialWorkingDay = calendarDay?.status === "special_working_day";
  const specialOverride =
    isSpecialWorkingDay &&
    calendarDay?.operatingHoursOverride?.isOpen === true &&
    isValidTimeHHmm(calendarDay.operatingHoursOverride.openTime) &&
    isValidTimeHHmm(calendarDay.operatingHoursOverride.closeTime) &&
    calendarDay.operatingHoursOverride.openTime <
      calendarDay.operatingHoursOverride.closeTime
      ? {
          startTime: calendarDay.operatingHoursOverride.openTime,
          endTime: calendarDay.operatingHoursOverride.closeTime,
        }
      : null;

  if (specialOverride) {
    // If staff has a custom weekly schedule that is open on this weekday, keep their custom shifts;
    // otherwise fall back to the special working day's hours.
    const customWeeklyDay =
      activeRoster && Array.isArray(activeRoster.weeklySchedule)
        ? activeRoster.weeklySchedule.find((d) => d.dayOfWeek === resolvedDow)
        : null;
    if (customWeeklyDay && customWeeklyDay.isWorkingDay) {
      const customShifts = normalizeShifts(customWeeklyDay.shifts);
      if (customShifts.length > 0) {
        return {
          date: dateStr,
          dayOfWeek: resolvedDow,
          source: ROSTER_SOURCES.CUSTOM_ROSTER,
          isWorkingDay: true,
          isBranchClosed: false,
          isCustomRoster: true,
          isConfigured: true,
          shifts: customShifts,
          startTime: customShifts[0].startTime,
          endTime: customShifts[customShifts.length - 1].endTime,
          reason: null,
        };
      }
    }
    return {
      date: dateStr,
      dayOfWeek: resolvedDow,
      source: ROSTER_SOURCES.SPECIAL_WORKING_DAY,
      isWorkingDay: true,
      isBranchClosed: false,
      isCustomRoster: false,
      isConfigured: true,
      shifts: [specialOverride],
      startTime: specialOverride.startTime,
      endTime: specialOverride.endTime,
      reason: calendarDay.event?.name || null,
    };
  }

  // 4. Active staff custom weekly schedule (if non-empty)
  const hasCustomWeekly =
    activeRoster &&
    Array.isArray(activeRoster.weeklySchedule) &&
    activeRoster.weeklySchedule.length > 0;
  if (hasCustomWeekly) {
    const weeklyDay = activeRoster.weeklySchedule.find(
      (d) => d.dayOfWeek === resolvedDow,
    );
    // On a special_working_day (without operatingHoursOverride), a normal weekly-off day becomes working
    if (!weeklyDay || !weeklyDay.isWorkingDay) {
      if (isSpecialWorkingDay) {
        return {
          date: dateStr,
          dayOfWeek: resolvedDow,
          source: ROSTER_SOURCES.SPECIAL_WORKING_DAY,
          isWorkingDay: true,
          isBranchClosed: false,
          isCustomRoster: false,
          isConfigured: false,
          shifts: [],
          startTime: null,
          endTime: null,
          reason: calendarDay.event?.name || null,
        };
      }
      return {
        date: dateStr,
        dayOfWeek: resolvedDow,
        source: ROSTER_SOURCES.CUSTOM_ROSTER,
        isWorkingDay: false,
        isBranchClosed: false,
        isCustomRoster: true,
        isConfigured: true,
        shifts: [],
        startTime: null,
        endTime: null,
        reason: null,
      };
    }

    const validShifts = normalizeShifts(weeklyDay.shifts);
    return {
      date: dateStr,
      dayOfWeek: resolvedDow,
      source: ROSTER_SOURCES.CUSTOM_ROSTER,
      isWorkingDay: true,
      isBranchClosed: false,
      isCustomRoster: true,
      isConfigured: true,
      shifts: validShifts,
      startTime: validShifts.length > 0 ? validShifts[0].startTime : null,
      endTime:
        validShifts.length > 0
          ? validShifts[validShifts.length - 1].endTime
          : null,
      reason: null,
    };
  }

  // 5. Calendar weekly_off for staff inheriting branch schedule
  if (calendarDay?.status === "weekly_off") {
    return {
      date: dateStr,
      dayOfWeek: resolvedDow,
      source: ROSTER_SOURCES.BRANCH_HOURS,
      isWorkingDay: false,
      isBranchClosed: true,
      isCustomRoster: false,
      isConfigured: true,
      shifts: [],
      startTime: null,
      endTime: null,
      reason: null,
    };
  }

  // 6. Fallback to Branch.operatingHours (+ explicit weeklyOffDays)
  const dayHours = getOperatingHoursForDay(branchOperatingHours, resolvedDow);
  if (!dayHours.isConfigured) {
    return {
      date: dateStr,
      dayOfWeek: resolvedDow,
      source: ROSTER_SOURCES.UNCONFIGURED,
      isWorkingDay: true,
      isBranchClosed: false,
      isCustomRoster: false,
      isConfigured: false,
      shifts: [],
      startTime: null,
      endTime: null,
      reason: null,
    };
  }

  if (
    !isSpecialWorkingDay &&
    (dayHours.isOpen === false ||
      isWeeklyOffDayForBranch(
        resolvedDow,
        dayHours,
        weeklyOffDays,
        isExplicitWeeklyOffSource,
      ))
  ) {
    return {
      date: dateStr,
      dayOfWeek: resolvedDow,
      source: ROSTER_SOURCES.BRANCH_HOURS,
      isWorkingDay: false,
      isBranchClosed: true,
      isCustomRoster: false,
      isConfigured: true,
      shifts: [],
      startTime: null,
      endTime: null,
      reason: null,
    };
  }

  if (
    dayHours.isOpen === true &&
    isValidTimeHHmm(dayHours.openTime) &&
    isValidTimeHHmm(dayHours.closeTime) &&
    dayHours.openTime < dayHours.closeTime
  ) {
    return {
      date: dateStr,
      dayOfWeek: resolvedDow,
      source: ROSTER_SOURCES.BRANCH_HOURS,
      isWorkingDay: true,
      isBranchClosed: false,
      isCustomRoster: false,
      isConfigured: true,
      shifts: [{ startTime: dayHours.openTime, endTime: dayHours.closeTime }],
      startTime: dayHours.openTime,
      endTime: dayHours.closeTime,
      reason: null,
    };
  }

  // 7. Branch hours configured for this day as open, but missing/malformed time window
  return {
    date: dateStr,
    dayOfWeek: resolvedDow,
    source: ROSTER_SOURCES.UNCONFIGURED,
    isWorkingDay: true,
    isBranchClosed: false,
    isCustomRoster: false,
    isConfigured: false,
    shifts: [],
    startTime: null,
    endTime: null,
    reason: null,
  };
}
