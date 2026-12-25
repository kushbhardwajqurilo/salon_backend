import { z } from "zod";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

export const getStaffAvailabilityQuerySchema = z.object({
  query: z.object({
    branchId: z.string().optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD"),
    startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:mm").optional(),
    endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:mm").optional(),
    duration: z.string().optional().transform((val) => (val ? Number(val) : 30)),
    serviceIds: z.union([z.string(), z.array(z.string())]).optional(),
    staffId: z.string().regex(objectIdRegex, "Invalid staffId").optional(),
    excludeAppointmentId: z.string().regex(objectIdRegex, "Invalid excludeAppointmentId").optional(),
  }),
});

export const getCalendarAvailabilityQuerySchema = z.object({
  query: z.object({
    branchId: z.string().optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD").optional(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD").optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD").optional(),
    staffId: z.string().regex(objectIdRegex, "Invalid staffId").optional(),
  }),
});

const hhmmSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:mm");

const shiftWindowSchema = z
  .object({
    startTime: hhmmSchema,
    endTime: hhmmSchema,
  })
  .refine((s) => s.startTime < s.endTime, {
    message: "Shift endTime must be strictly after startTime",
  });

const validateNonOverlappingShifts = (shifts, ctx, pathPrefix, label) => {
  if (!Array.isArray(shifts) || shifts.length <= 1) return;
  const sorted = [...shifts].sort((a, b) => a.startTime.localeCompare(b.startTime));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].startTime < sorted[i - 1].endTime) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: pathPrefix,
        message: `Overlapping shifts detected for ${label}: ${sorted[i - 1].startTime}-${sorted[i - 1].endTime} and ${sorted[i].startTime}-${sorted[i].endTime}`,
      });
      return;
    }
  }
};

export const updateStaffRosterSchema = z.object({
  body: z
    .object({
      branchId: z.string().regex(objectIdRegex, "Invalid branchId"),
      effectiveFrom: z.string().optional(),
      effectiveTo: z.string().nullable().optional(),
      weeklySchedule: z
        .array(
          z.object({
            dayOfWeek: z.number().int().min(0).max(6),
            isWorkingDay: z.boolean(),
            shifts: z.array(shiftWindowSchema).optional().default([]),
          }),
        )
        .optional(),
      overrides: z
        .array(
          z.object({
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD"),
            isWorkingDay: z.boolean(),
            reason: z.string().optional().default(""),
            shifts: z.array(shiftWindowSchema).optional().default([]),
          }),
        )
        .optional(),
    })
    .superRefine((val, ctx) => {
      if (val.effectiveFrom && val.effectiveTo) {
        const from = new Date(val.effectiveFrom);
        const to = new Date(val.effectiveTo);
        if (
          !Number.isNaN(from.getTime()) &&
          !Number.isNaN(to.getTime()) &&
          from > to
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["effectiveTo"],
            message: "effectiveTo must be on or after effectiveFrom",
          });
        }
      }

      if (Array.isArray(val.weeklySchedule)) {
        const seenDays = new Set();
        val.weeklySchedule.forEach((day, idx) => {
          if (seenDays.has(day.dayOfWeek)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["weeklySchedule", idx, "dayOfWeek"],
              message: `Duplicate dayOfWeek entry: ${day.dayOfWeek}`,
            });
          }
          seenDays.add(day.dayOfWeek);
          if (day.isWorkingDay) {
            validateNonOverlappingShifts(
              day.shifts,
              ctx,
              ["weeklySchedule", idx, "shifts"],
              `dayOfWeek ${day.dayOfWeek}`,
            );
          }
        });
      }

      if (Array.isArray(val.overrides)) {
        const seenDates = new Set();
        val.overrides.forEach((ov, idx) => {
          if (seenDates.has(ov.date)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["overrides", idx, "date"],
              message: `Duplicate override date: ${ov.date}`,
            });
          }
          seenDates.add(ov.date);
          if (ov.isWorkingDay) {
            validateNonOverlappingShifts(
              ov.shifts,
              ctx,
              ["overrides", idx, "shifts"],
              `date ${ov.date}`,
            );
          }
        });
      }
    }),
});

export const resetStaffRosterSchema = z.object({
  query: z
    .object({
      branchId: z.string().regex(objectIdRegex, "Invalid branchId").optional(),
    })
    .optional(),
});
