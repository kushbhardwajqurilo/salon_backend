import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { createAppointmentSchema } from "../../validation/appointments/appointment.validation.js";
import { validate } from "../../middleware/validate.js";
import { AppointmentService } from "../../services/appointments/appointment.service.js";
import { CalendarResolverService } from "../../services/holidays/calendarResolver.service.js";

const VALID_ID = "507f1f77bcf86cd799439011";

const buildValidBody = (overrides = {}) => ({
  branchId: VALID_ID,
  customerId: VALID_ID,
  staffId: null,
  serviceIds: [VALID_ID],
  date: "2026-12-31",
  startTime: "21:30",
  bookingType: "walk_in",
  ...overrides,
});

const runValidateMiddleware = async (body) => {
  const req = { body: { ...body }, query: {}, params: {} };
  const res = {};
  let capturedErr = null;
  const middleware = validate(createAppointmentSchema);

  await new Promise((resolve) => {
    const next = (err) => {
      capturedErr = err || null;
      resolve();
    };
    middleware(req, res, next);
  });

  return { req, err: capturedErr };
};

describe("createAppointmentSchema — allowAfterHours preservation", () => {
  it("accepts allowAfterHours: true", () => {
    const parsed = createAppointmentSchema.parse({
      body: buildValidBody({ allowAfterHours: true }),
    });
    expect(parsed.body.allowAfterHours).toBe(true);
  });

  it("accepts allowAfterHours: false", () => {
    const parsed = createAppointmentSchema.parse({
      body: buildValidBody({ allowAfterHours: false }),
    });
    expect(parsed.body.allowAfterHours).toBe(false);
  });

  it("remains optional and backward-compatible when omitted", () => {
    const parsed = createAppointmentSchema.parse({
      body: buildValidBody(),
    });
    expect(parsed.body.allowAfterHours).toBeUndefined();
    expect("allowAfterHours" in parsed.body).toBe(false);
  });

  it("rejects allowAfterHours when supplied as a string", () => {
    const result = createAppointmentSchema.safeParse({
      body: buildValidBody({ allowAfterHours: "true" }),
    });
    expect(result.success).toBe(false);
  });

  it("rejects allowAfterHours when supplied as a number", () => {
    const result = createAppointmentSchema.safeParse({
      body: buildValidBody({ allowAfterHours: 1 }),
    });
    expect(result.success).toBe(false);
  });

  it("rejects allowAfterHours when supplied as null (no silent coercion)", () => {
    const result = createAppointmentSchema.safeParse({
      body: buildValidBody({ allowAfterHours: null }),
    });
    expect(result.success).toBe(false);
  });
});

describe("validate(createAppointmentSchema) middleware — allowAfterHours", () => {
  it("preserves allowAfterHours: true on req.body after stripping unknown keys", async () => {
    const { req, err } = await runValidateMiddleware(
      buildValidBody({ allowAfterHours: true, unknownExtraField: "strip-me" }),
    );
    expect(err).toBeNull();
    expect(req.body.allowAfterHours).toBe(true);
    expect(req.body.unknownExtraField).toBeUndefined();
  });

  it("preserves allowAfterHours: false on req.body", async () => {
    const { req, err } = await runValidateMiddleware(
      buildValidBody({ allowAfterHours: false }),
    );
    expect(err).toBeNull();
    expect(req.body.allowAfterHours).toBe(false);
  });

  it("leaves allowAfterHours undefined when omitted", async () => {
    const { req, err } = await runValidateMiddleware(buildValidBody());
    expect(err).toBeNull();
    expect(req.body.allowAfterHours).toBeUndefined();
  });

  it("rejects invalid non-boolean allowAfterHours via middleware", async () => {
    const { err } = await runValidateMiddleware(
      buildValidBody({ allowAfterHours: "yes" }),
    );
    expect(err).toBeTruthy();
  });

  it("supports walk-in payload with staffId: null and valid assigned staffId", async () => {
    const walkIn = await runValidateMiddleware(
      buildValidBody({ staffId: null, allowAfterHours: true }),
    );
    expect(walkIn.err).toBeNull();
    expect(walkIn.req.body.staffId).toBeNull();
    expect(walkIn.req.body.allowAfterHours).toBe(true);

    const assigned = await runValidateMiddleware(
      buildValidBody({ staffId: VALID_ID, allowAfterHours: true }),
    );
    expect(assigned.err).toBeNull();
    expect(assigned.req.body.staffId).toBe(VALID_ID);
    expect(assigned.req.body.allowAfterHours).toBe(true);
  });
});

describe("AppointmentService.validateBranchCalendar — allowAfterHours semantics", () => {
  const service = new AppointmentService();
  const branch = {
    operatingHours: {
      thursday: { isOpen: true, openTime: "09:00", closeTime: "19:00" },
    },
  };
  let resolveSpy;

  beforeEach(() => {
    resolveSpy = jest
      .spyOn(CalendarResolverService.prototype, "resolveCalendarRange")
      .mockResolvedValue({
        days: [{ date: "2026-12-31", isWorkingDay: true, status: "working_day" }],
      });
  });

  afterEach(() => {
    resolveSpy.mockRestore();
  });

  it("allows appointment within operating hours when override is omitted or false", async () => {
    await expect(
      service.validateBranchCalendar(VALID_ID, VALID_ID, "2026-12-31", "10:00", branch, {}),
    ).resolves.toBeUndefined();
    await expect(
      service.validateBranchCalendar(VALID_ID, VALID_ID, "2026-12-31", "10:00", branch, {
        allowAfterHours: false,
      }),
    ).resolves.toBeUndefined();
  });

  it("rejects appointment outside operating hours with BRANCH_CLOSED when override is omitted or false", async () => {
    await expect(
      service.validateBranchCalendar(VALID_ID, VALID_ID, "2026-12-31", "21:30", branch, {}),
    ).rejects.toThrow(/Enable "Allow after-hours booking"/);

    await expect(
      service.validateBranchCalendar(VALID_ID, VALID_ID, "2026-12-31", "21:30", branch, {
        allowAfterHours: false,
      }),
    ).rejects.toThrow(/Enable "Allow after-hours booking"/);
  });

  it("honours allowAfterHours: true outside normal branch operating hours", async () => {
    await expect(
      service.validateBranchCalendar(VALID_ID, VALID_ID, "2026-12-31", "21:30", branch, {
        allowAfterHours: true,
      }),
    ).resolves.toBeUndefined();
  });

  it("still rejects holidays/closed calendar days even when allowAfterHours is true", async () => {
    resolveSpy.mockResolvedValueOnce({
      days: [
        {
          date: "2026-12-31",
          isWorkingDay: false,
          status: "holiday",
          event: { name: "New Year Eve Closure" },
        },
      ],
    });

    await expect(
      service.validateBranchCalendar(VALID_ID, VALID_ID, "2026-12-31", "21:30", branch, {
        allowAfterHours: true,
      }),
    ).rejects.toThrow(/Branch is closed on 2026-12-31 \(New Year Eve Closure\)/);
  });
});
