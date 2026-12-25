/**
 * Pure domain helpers for appointment turnaround/cleanup buffers.
 *
 * Separates three distinct concepts:
 * 1. Service Window (billable, customer-facing): [startAt, endAt)
 * 2. Turnaround Buffer: cleanup/prep time after an appointment before the next client
 *    Occupied/Blocked Window: [startAt, blockedEndAt) where blockedEndAt = endAt + bufferMinutes
 * 3. Cross-branch Travel Buffer: handled separately in staffAvailability.service.js
 */

export const MAX_BUFFER_MINUTES = 240;

/**
 * Clamp and normalize a raw buffer value to a safe integer in [0, MAX_BUFFER_MINUTES].
 */
export function normalizeBufferMinutes(value) {
  if (value === undefined || value === null || value === "") return 0;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(Math.round(num), MAX_BUFFER_MINUTES);
}

/**
 * Resolves the effective appointment turnaround buffer from:
 * - baseBufferSetting: resolved `{ value, source }` from SettingsResolverService (or raw number)
 * - serviceBuffers: array of service-level bufferMinutes numbers
 *
 * Uses Math.max(baseBuffer, maxServiceBuffer) so org/branch policy is a floor
 * and specialized services can require a longer turnaround without double-stacking.
 */
export function resolveEffectiveAppointmentBuffer({
  baseBufferSetting = null,
  serviceBuffers = [],
} = {}) {
  const rawBase =
    baseBufferSetting && typeof baseBufferSetting === "object"
      ? baseBufferSetting.value
      : baseBufferSetting;
  const baseSource =
    baseBufferSetting && typeof baseBufferSetting === "object"
      ? baseBufferSetting.source || "system_default"
      : rawBase !== undefined && rawBase !== null
        ? "organization"
        : "system_default";

  const baseBuffer = normalizeBufferMinutes(rawBase);

  let maxServiceBuffer = 0;
  for (const sb of serviceBuffers || []) {
    const normalized = normalizeBufferMinutes(sb);
    if (normalized > maxServiceBuffer) {
      maxServiceBuffer = normalized;
    }
  }

  if (maxServiceBuffer > baseBuffer) {
    return {
      bufferMinutes: maxServiceBuffer,
      bufferSource: "service_max",
    };
  }

  return {
    bufferMinutes: baseBuffer,
    bufferSource: baseSource,
  };
}

/**
 * Computes blockedEndAt = endAt + bufferMinutes * 60_000.
 * Never modifies endAt or totalDuration.
 */
export function computeBlockedEndAt(endAt, bufferMinutes = 0) {
  const endDate = endAt instanceof Date ? endAt : new Date(endAt);
  const safeBuffer = normalizeBufferMinutes(bufferMinutes);
  return new Date(endDate.getTime() + safeBuffer * 60000);
}

/**
 * Returns the authoritative blocked end Date for an existing appointment,
 * safely falling back for legacy documents without blockedEndAt.
 */
export function getEffectiveBlockedEndAt(appointment) {
  if (!appointment) return null;
  if (appointment.blockedEndAt) {
    const parsed = new Date(appointment.blockedEndAt);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  const endDate = new Date(appointment.endAt);
  const safeBuffer = normalizeBufferMinutes(appointment.bufferMinutes);
  return new Date(endDate.getTime() + safeBuffer * 60000);
}

/**
 * Evaluates whether a candidate interval [newStartAt, newBlockedEndAt)
 * conflicts with an existing appointment's service or buffer window.
 *
 * Returns:
 * - "service_overlap" when the raw service windows overlap
 * - "buffer_conflict" when raw service windows do not overlap, but buffer windows do
 * - null when there is no conflict
 */
export function classifySameBranchConflict({
  newStartAt,
  newEndAt,
  newBlockedEndAt,
  existingStartAt,
  existingEndAt,
  existingBlockedEndAt,
}) {
  const ns = newStartAt instanceof Date ? newStartAt.getTime() : new Date(newStartAt).getTime();
  const ne = newEndAt instanceof Date ? newEndAt.getTime() : new Date(newEndAt).getTime();
  const nb = newBlockedEndAt
    ? (newBlockedEndAt instanceof Date ? newBlockedEndAt.getTime() : new Date(newBlockedEndAt).getTime())
    : ne;

  const es = existingStartAt instanceof Date ? existingStartAt.getTime() : new Date(existingStartAt).getTime();
  const ee = existingEndAt instanceof Date ? existingEndAt.getTime() : new Date(existingEndAt).getTime();
  const eb = existingBlockedEndAt
    ? (existingBlockedEndAt instanceof Date ? existingBlockedEndAt.getTime() : new Date(existingBlockedEndAt).getTime())
    : ee;

  // Direct service-time overlap
  if (Math.max(ns, es) < Math.min(ne, ee)) {
    return "service_overlap";
  }

  // Turnaround buffer overlap (either existing buffer spills into new, or new buffer spills into existing)
  if (Math.max(ns, es) < Math.min(nb, eb)) {
    return "buffer_conflict";
  }

  return null;
}
