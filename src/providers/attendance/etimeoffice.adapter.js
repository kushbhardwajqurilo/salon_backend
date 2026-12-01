// eTimeOffice Adapter Boundary — Salon Project Unisex Parlour ERP
// 
// The polling transport and checkpointing live in etimeoffice.service.js.
// This adapter normalizes fetched provider events for shared ingestion.
// Provider credentials are organization-scoped and separate from user auth.
//
// Integration stages (sequential, not simultaneous):
//  1. Provider configuration setup (org-scoped, credentials encrypted)
//  2. Raw provider delivery → ProviderDeliveryLog
//  3. Adapter normalization → RawProviderEvent
//  4. Server-side StaffDeviceMapping lookup → AttendancePunch
//  5. Unmapped events retained in RawProviderEvent until authorized resolution
//  5. Checkpoint advancement after durable processing

export default class eTimeAdapter {
  constructor(config) {
    this.config = config;
    this.name = 'eTimeOffice';
  }

  // Validate provider request — polling sync is initiated internally by our backend
  validateRequestSource() {
    return null;
  }

  // Normalize E-TimeOffice punch payload into the standard RawProviderEvent shape
  normalizePayload(rawPayload) {
    const raw = rawPayload?.raw || rawPayload || {};
    const externalEmployeeCode = String(
      rawPayload?.externalEmployeeCode || raw.Empcode || "",
    ).trim();
    const deviceId = String(
      rawPayload?.deviceId ||
        raw.mcid ||
        raw.SerialNumber ||
        raw.DeviceSerialNo ||
        "default",
    ).trim();
    const punchTime = rawPayload?.punchTime;
    const providerEventId = String(
      rawPayload?.eventId ||
        `eTimeOffice-${externalEmployeeCode}-${raw.ID || punchTime}`,
    );

    if (!externalEmployeeCode) {
      throw new Error("eTimeOffice adapter: missing Empcode in punch payload.");
    }
    if (!punchTime || !Number.isFinite(new Date(punchTime).getTime())) {
      throw new Error("eTimeOffice adapter: missing or invalid punch time.");
    }

    const rawFlag = String(raw.M_Flag ?? rawPayload?.punchType ?? "").trim().toLowerCase();
    let punchType = null;
    if (rawFlag === "out" || rawFlag === "o" || rawFlag === "1") {
      punchType = "out";
    } else if (rawFlag === "in" || rawFlag === "i" || rawFlag === "0") {
      punchType = "in";
    }
    if (!punchType) {
      throw new Error("eTimeOffice adapter: unsupported punch type.");
    }

    return {
      provider: "eTimeOffice",
      externalEventId: providerEventId,
      deviceId,
      externalEmployeeCode,
      punchAt: punchTime,
      punchType,
      rawPayload: raw,
    };
  }

}

// Staff mapping and checkpoint persistence are handled by the shared ingestion service.