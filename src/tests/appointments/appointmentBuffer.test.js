import { describe, expect, test } from "@jest/globals";
import {
  normalizeBufferMinutes,
  resolveEffectiveAppointmentBuffer,
  computeBlockedEndAt,
  getEffectiveBlockedEndAt,
  classifySameBranchConflict,
} from "../../utils/appointmentBuffer.js";
import { SettingsResolverService } from "../../services/settings/settingsResolver.service.js";

describe("appointmentBuffer utilities", () => {
  test("normalizeBufferMinutes clamps and handles null/undefined/negative", () => {
    expect(normalizeBufferMinutes(null)).toBe(0);
    expect(normalizeBufferMinutes(undefined)).toBe(0);
    expect(normalizeBufferMinutes(-5)).toBe(0);
    expect(normalizeBufferMinutes(0)).toBe(0);
    expect(normalizeBufferMinutes(15)).toBe(15);
    expect(normalizeBufferMinutes(999)).toBe(240);
  });

  test("resolveEffectiveAppointmentBuffer preserves explicit 0 and takes Math.max with services", () => {
    expect(
      resolveEffectiveAppointmentBuffer({
        baseBufferSetting: { value: 0, source: "branch_override" },
        serviceBuffers: [0, 0],
      }),
    ).toEqual({ bufferMinutes: 0, bufferSource: "branch_override" });

    expect(
      resolveEffectiveAppointmentBuffer({
        baseBufferSetting: { value: 15, source: "organization" },
        serviceBuffers: [5, 10],
      }),
    ).toEqual({ bufferMinutes: 15, bufferSource: "organization" });

    expect(
      resolveEffectiveAppointmentBuffer({
        baseBufferSetting: { value: 10, source: "organization" },
        serviceBuffers: [5, 25],
      }),
    ).toEqual({ bufferMinutes: 25, bufferSource: "service_max" });
  });

  test("computeBlockedEndAt and getEffectiveBlockedEndAt work with snapshots and legacy docs", () => {
    const endAt = new Date("2026-12-25T10:30:00.000Z");
    const blocked = computeBlockedEndAt(endAt, 15);
    expect(blocked.toISOString()).toBe("2026-12-25T10:45:00.000Z");

    expect(getEffectiveBlockedEndAt({ endAt, bufferMinutes: 10 }).toISOString()).toBe(
      "2026-12-25T10:40:00.000Z",
    );
    expect(getEffectiveBlockedEndAt({ endAt, blockedEndAt: blocked, bufferMinutes: 0 }).toISOString()).toBe(
      "2026-12-25T10:45:00.000Z",
    );
  });

  test("classifySameBranchConflict differentiates overlap, buffer conflict, and valid boundary", () => {
    const existingStartAt = new Date("2026-12-25T10:00:00.000Z");
    const existingEndAt = new Date("2026-12-25T10:30:00.000Z");
    const existingBlockedEndAt = new Date("2026-12-25T10:40:00.000Z");

    // Direct service overlap (10:15 - 10:45)
    expect(
      classifySameBranchConflict({
        newStartAt: new Date("2026-12-25T10:15:00.000Z"),
        newEndAt: new Date("2026-12-25T10:45:00.000Z"),
        newBlockedEndAt: new Date("2026-12-25T10:55:00.000Z"),
        existingStartAt,
        existingEndAt,
        existingBlockedEndAt,
      }),
    ).toBe("service_overlap");

    // Existing buffer spills into new appointment (10:30 - 11:00)
    expect(
      classifySameBranchConflict({
        newStartAt: new Date("2026-12-25T10:30:00.000Z"),
        newEndAt: new Date("2026-12-25T11:00:00.000Z"),
        newBlockedEndAt: new Date("2026-12-25T11:10:00.000Z"),
        existingStartAt,
        existingEndAt,
        existingBlockedEndAt,
      }),
    ).toBe("buffer_conflict");

    // New appointment's buffer spills into existing appointment (09:25 - 09:55 + 10m = 10:05)
    expect(
      classifySameBranchConflict({
        newStartAt: new Date("2026-12-25T09:25:00.000Z"),
        newEndAt: new Date("2026-12-25T09:55:00.000Z"),
        newBlockedEndAt: new Date("2026-12-25T10:05:00.000Z"),
        existingStartAt,
        existingEndAt,
        existingBlockedEndAt,
      }),
    ).toBe("buffer_conflict");

    // Exact boundary after buffer (10:40 - 11:10)
    expect(
      classifySameBranchConflict({
        newStartAt: new Date("2026-12-25T10:40:00.000Z"),
        newEndAt: new Date("2026-12-25T11:10:00.000Z"),
        newBlockedEndAt: new Date("2026-12-25T11:20:00.000Z"),
        existingStartAt,
        existingEndAt,
        existingBlockedEndAt,
      }),
    ).toBeNull();
  });

  test("SettingsResolverService does not let legacy branch.bufferMinutes=0 shadow org default", () => {
    const resolver = new SettingsResolverService();
    const resolved = resolver.resolveFromDocuments({
      orgSettings: { defaults: { appointmentBufferMinutes: 15 } },
      branch: { _id: "b1", bufferMinutes: 0 },
      branchSettings: { appointmentOverrides: { bufferMinutes: null } },
    });
    expect(resolved.appointments.bufferMinutes).toEqual({
      value: 15,
      source: "organization",
    });

    const explicitZero = resolver.resolveFromDocuments({
      orgSettings: { defaults: { appointmentBufferMinutes: 15 } },
      branch: { _id: "b1", bufferMinutes: 0 },
      branchSettings: { appointmentOverrides: { bufferMinutes: 0 } },
    });
    expect(explicitZero.appointments.bufferMinutes).toEqual({
      value: 0,
      source: "branch_override",
    });
  });
});
