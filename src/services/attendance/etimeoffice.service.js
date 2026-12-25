/**
 * E-TimeOffice Biometric Attendance Sync Service
 *
 * Polls documented daily IN/OUT summaries and checkpoints by branch-local date.
 * A one-day overlap and stable event IDs make retries idempotent.
 */

import { ProviderConfiguration } from "../../models/attendance/ProviderConfiguration.model.js";
import { ProviderSyncState } from "../../models/attendance/ProviderSyncState.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { decryptCredentials } from "../../utils/encryption.js";
import { logger } from "../../utils/logger.js";
import { ingestProviderEvents } from "./attendance.service.js";

const DEFAULT_ETIMEOFFICE_BASE_URL = "https://api.etimeoffice.com/api";
const ETIMEOFFICE_CHECKPOINT_DEVICE_PREFIX = "etimeoffice-api";
const ETIMEOFFICE_SUMMARY_DEVICE_ID = "default";

function normalizeBaseUrl(url) {
  return (url || process.env.ETIMEOFFICE_BASE_URL || DEFAULT_ETIMEOFFICE_BASE_URL).replace(/\/+$/, "");
}

/**
 * Resolve E-TimeOffice credentials using a production-grade DB-first strategy:
 * 1. Look up active ProviderConfiguration in MongoDB for (organizationId, branchId).
 * 2. Fail closed if the branch explicitly deactivated the provider.
 * 3. Decrypt stored credentials via AES-256-GCM.
 * 4. Fall back to .env ONLY in non-production environments when no DB record exists.
 */
export async function resolveETimeOfficeConfig({ organizationId, branchId }) {
  if (!organizationId || !branchId) {
    throw new Error("organizationId and branchId are required to resolve E-TimeOffice config.");
  }

  const config = await ProviderConfiguration.findOne({
    organizationId,
    branchId,
    providerName: "eTimeOffice",
  }).lean();

  if (config) {
    if (!config.isActive) {
      throw new Error("E-TimeOffice provider is deactivated for this branch.");
    }
    let creds = null;
    try {
      creds = decryptCredentials(config.credentials) || {};
    } catch (decryptErr) {
      if (process.env.NODE_ENV === "production") {
        throw new Error(
          "Unable to decrypt E-TimeOffice credentials. Please re-save the provider configuration.",
        );
      }
      logger.warn(
        `[AttendanceSync] Failed to decrypt DB credentials for branch ${branchId} (${decryptErr.message}); falling back to .env in non-production.`,
      );
      creds = null;
    }

    if (creds?.corporateId && creds?.username && creds?.password) {
      return {
        source: "database",
        baseUrl: normalizeBaseUrl(config.endpointUrl),
        corporateId: creds.corporateId,
        username: creds.username,
        password: creds.password,
      };
    }

    if (process.env.NODE_ENV === "production") {
      throw new Error("E-TimeOffice DB configuration is missing required credentials.");
    }
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("No active E-TimeOffice configuration found in database for this branch.");
  }

  const corporateId = process.env.ETIMEOFFICE_CORPORATE_ID;
  const username = process.env.ETIMEOFFICE_USERNAME;
  const password = process.env.ETIMEOFFICE_PASSWORD;
  if (!corporateId || !username || !password) {
    throw new Error("No E-TimeOffice DB configuration found and .env fallback credentials are incomplete.");
  }

  return {
    source: "env",
    baseUrl: normalizeBaseUrl(),
    corporateId,
    username,
    password,
  };
}

/**
 * Build Basic Auth header per E-TimeOffice specification:
 * Base64(Corporateid:Username:Password:True)
 */
export function buildETimeOfficeAuthHeader({
  corporateId = process.env.ETIMEOFFICE_CORPORATE_ID,
  username = process.env.ETIMEOFFICE_USERNAME,
  password = process.env.ETIMEOFFICE_PASSWORD,
} = {}) {
  if (!corporateId || !username || !password) {
    throw new Error(
      "Missing E-TimeOffice credentials (ETIMEOFFICE_CORPORATE_ID, ETIMEOFFICE_USERNAME, ETIMEOFFICE_PASSWORD)",
    );
  }
  const raw = `${corporateId}:${username}:${password}:True`;
  const encoded = Buffer.from(raw, "utf8").toString("base64");
  return `Basic ${encoded}`;
}

function parseProviderDateParts(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return { day, month, year };
}

function providerDateToIso(value) {
  const parts = parseProviderDateParts(value);
  return parts
    ? `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`
    : null;
}

function getLocalDate(instant, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(instant)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addCalendarDays(isoDate, days) {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function formatProviderDate(isoDate) {
  const [year, month, day] = isoDate.split("-");
  return `${day}/${month}/${year}`;
}

/**
 * Convert E-TimeOffice local wall-clock time to a UTC instant using the branch timezone.
 */
export function parseETimeOfficeDate(punchDateStr, timeZone = "UTC") {
  if (!punchDateStr || typeof punchDateStr !== "string") return null;
  const match = punchDateStr.trim().match(
    /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (!match) return null;
  const [, dayText, monthText, yearText, hourText = "00", minuteText = "00", secondText = "00"] = match;
  const day = Number(dayText);
  const month = Number(monthText);
  const year = Number(yearText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const validDate = parseProviderDateParts(`${dayText}/${monthText}/${yearText}`);
  if (!validDate || hour > 23 || minute > 59 || second > 59) return null;

  const expectedLocal = [year, month, day, hour, minute, second];
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  let timestamp = localAsUtc;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const formatted = Object.fromEntries(
      formatter
        .formatToParts(new Date(timestamp))
        .filter(({ type }) => type !== "literal")
        .map(({ type, value }) => [type, Number(value)]),
    );
    const representedAsUtc = Date.UTC(
      formatted.year,
      formatted.month - 1,
      formatted.day,
      formatted.hour,
      formatted.minute,
      formatted.second,
    );
    const adjusted = localAsUtc - (representedAsUtc - timestamp);
    if (adjusted === timestamp) break;
    timestamp = adjusted;
  }
  const actual = Object.fromEntries(
    formatter
      .formatToParts(new Date(timestamp))
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, Number(value)]),
  );
  if (
    actual.year !== expectedLocal[0] ||
    actual.month !== expectedLocal[1] ||
    actual.day !== expectedLocal[2] ||
    actual.hour !== expectedLocal[3] ||
    actual.minute !== expectedLocal[4] ||
    actual.second !== expectedLocal[5]
  ) {
    return null;
  }
  return new Date(timestamp);
}

function parseSummaryTime(value) {
  if (value === undefined || value === null) return undefined;
  const normalized = String(value ?? "").trim();
  if (!normalized || normalized === "--:--") return null;
  if (!/^\d{2}:\d{2}(?::\d{2})?$/.test(normalized)) return undefined;
  const [hour, minute, second = "00"] = normalized.split(":").map(Number);
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
}

/**
 * Fetch E-TimeOffice's documented IN/OUT summary for a date or date range.
 * Keeps backward compatibility with the single `date` parameter.
 */
export async function fetchInOutPunchData({
  baseUrl,
  corporateId,
  username,
  password,
  date,
  fromDate,
  toDate,
}) {
  const startIso = fromDate || date;
  const endIso = toDate || fromDate || date;
  const url = new URL(`${normalizeBaseUrl(baseUrl)}/DownloadInOutPunchData`);
  url.searchParams.set("Empcode", "ALL");
  url.searchParams.set("FromDate", formatProviderDate(startIso));
  url.searchParams.set("ToDate", formatProviderDate(endIso));

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Authorization: buildETimeOfficeAuthHeader({
        corporateId,
        username,
        password,
      }),
      "Content-Type": "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(
      `E-TimeOffice API error: ${response.status} ${response.statusText}`,
    );
  }

  const payload = await response.json();
  if (payload?.Error) {
    throw new Error(`E-TimeOffice API returned error: ${payload.Msg}`);
  }
  if (!Array.isArray(payload?.InOutPunchData)) {
    throw new Error("E-TimeOffice API response is missing InOutPunchData.");
  }
  return payload.InOutPunchData;
}

const inFlightBranches = new Set();
const SYNC_LEASE_MS = 5 * 60 * 1000; // 5-minute lease auto-expires if a container crashes
const BACKFILL_CHUNK_DAYS = 7; // Keep API responses fast and avoid provider timeouts

function isValidIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  return (
    providerDateToIso(
      `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(0, 4)}`,
    ) === value
  );
}

async function acquireBranchSyncLock({ organizationId, branchId, owner }) {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + SYNC_LEASE_MS);
  const acquired = await ProviderConfiguration.findOneAndUpdate(
    {
      organizationId,
      branchId,
      providerName: "eTimeOffice",
      $or: [
        { syncLockUntil: null },
        { syncLockUntil: { $exists: false } },
        { syncLockUntil: { $lt: now } },
      ],
    },
    {
      $set: {
        syncStatus: "syncing",
        syncLockUntil: leaseUntil,
        syncLockOwner: owner,
        errorMessage: null,
      },
    },
    { returnDocument: "after" },
  );
  return acquired;
}

async function releaseBranchSyncLock({ organizationId, branchId, owner, updates }) {
  await ProviderConfiguration.findOneAndUpdate(
    {
      organizationId,
      branchId,
      providerName: "eTimeOffice",
      $or: [{ syncLockOwner: owner }, { syncLockOwner: null }],
    },
    {
      $set: {
        ...updates,
        syncLockUntil: null,
        syncLockOwner: null,
      },
    },
  ).catch(() => {});
}

/**
 * Sync attendance summaries for a single branch from E-TimeOffice.
 * Uses a DB-backed lease lock for deploy safety across containers/restarts,
 * chunks date ranges to avoid API timeouts, and checkpoints after each chunk.
 */
export async function syncETimeOfficeForBranch({
  organizationId,
  branchId,
  request = null,
  fromDate = null,
  toDate = null,
  isBackfill = false,
}) {
  const lockKey = `${organizationId}:${branchId}`;
  if (inFlightBranches.has(lockKey)) {
    return { skipped: true, reason: "Sync already in progress for this branch." };
  }

  const lockOwner = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  inFlightBranches.add(lockKey);
  let dbLockHeld = false;
  try {
    const config = await resolveETimeOfficeConfig({ organizationId, branchId });
    const branch = await Branch.findOne({
      _id: branchId,
      organizationId,
      isActive: true,
    })
      .select("timezone")
      .lean();
    if (!branch?.timezone) {
      throw new Error("Active branch with a valid timezone was not found.");
    }

    const today = getLocalDate(new Date(), branch.timezone);
    const hasCustomRange = Boolean(fromDate || toDate);
    if (hasCustomRange) {
      if (!isValidIsoDate(fromDate) || !isValidIsoDate(toDate)) {
        throw new Error("Invalid date range. Use YYYY-MM-DD for both fromDate and toDate.");
      }
      if (fromDate > toDate) {
        throw new Error("fromDate cannot be after toDate.");
      }
    }

    const checkpointDeviceId = `${ETIMEOFFICE_CHECKPOINT_DEVICE_PREFIX}-${branchId}`;

    if (config.source === "database") {
      const locked = await acquireBranchSyncLock({
        organizationId,
        branchId,
        owner: lockOwner,
      });
      if (!locked) {
        return {
          skipped: true,
          reason: "Another instance is currently syncing this branch. Please try again shortly.",
        };
      }
      dbLockHeld = true;
    }

    const syncState = await ProviderSyncState.findOne({
      organizationId,
      branchId,
      provider: "eTimeOffice",
      deviceId: checkpointDeviceId,
      streamIdentifier: "realtime",
    }).lean();

    const savedCheckpoint = syncState?.lastSuccessfulCheckpoint;
    const validSavedCheckpoint =
      isValidIsoDate(savedCheckpoint) && savedCheckpoint <= today
        ? savedCheckpoint
        : null;

    const rangeStart = hasCustomRange
      ? fromDate
      : validSavedCheckpoint || `${today.slice(0, 7)}-01`;
    const rangeEnd = hasCustomRange
      ? (toDate > today ? today : toDate)
      : today;

    let chunkStart = rangeStart;
    let ingestedCount = 0;
    let summaryRowCount = 0;
    let lastCompletedDate = validSavedCheckpoint;

    const chunkDays = hasCustomRange ? BACKFILL_CHUNK_DAYS : 1;
    while (chunkStart <= rangeEnd) {
      const candidateChunkEnd = addCalendarDays(chunkStart, chunkDays - 1);
      const chunkEnd = candidateChunkEnd > rangeEnd ? rangeEnd : candidateChunkEnd;

      const summaryRows = await fetchInOutPunchData({
        baseUrl: config.baseUrl,
        corporateId: config.corporateId,
        username: config.username,
        password: config.password,
        fromDate: chunkStart,
        toDate: chunkEnd,
      });
      summaryRowCount += summaryRows.length;

      const eventsById = new Map();
      for (const row of summaryRows) {
        const externalEmployeeCode = String(row.Empcode || "").trim();
        const summaryDate = providerDateToIso(row.DateString);
        if (
          !externalEmployeeCode ||
          !summaryDate ||
          summaryDate < chunkStart ||
          summaryDate > chunkEnd
        ) {
          throw new Error(
            `E-TimeOffice returned an invalid daily attendance row for ${chunkStart} to ${chunkEnd}.`,
          );
        }

        for (const [punchType, field] of [
          ["in", "INTime"],
          ["out", "OUTTime"],
        ]) {
          const time = parseSummaryTime(row[field]);
          if (time === undefined) {
            throw new Error(
              `E-TimeOffice returned an invalid ${field} for employee ${externalEmployeeCode} on ${summaryDate}.`,
            );
          }
          if (!time) continue;

          const punchAt = parseETimeOfficeDate(
            `${row.DateString} ${time}`,
            branch.timezone,
          );
          if (!punchAt) {
            throw new Error(
              `E-TimeOffice returned an invalid ${field} for employee ${externalEmployeeCode} on ${summaryDate}.`,
            );
          }
          const eventId = `etimeoffice-summary-${externalEmployeeCode}-${summaryDate}-${punchType}`;
          const event = {
            eventId,
            externalEmployeeCode,
            deviceId: ETIMEOFFICE_SUMMARY_DEVICE_ID,
            punchType,
            punchTime: punchAt.toISOString(),
            raw: row,
          };
          const existingEvent = eventsById.get(eventId);
          if (existingEvent && existingEvent.punchTime !== event.punchTime) {
            throw new Error(
              `E-TimeOffice returned conflicting ${field} values for employee ${externalEmployeeCode} on ${summaryDate}.`,
            );
          }
          eventsById.set(eventId, event);
        }
      }

      const events = [...eventsById.values()];
      if (events.length > 0) {
        const ingestResult = await ingestProviderEvents({
          organizationId,
          branchId,
          providerName: "eTimeOffice",
          streamIdentifier: "realtime",
          checkpoint: chunkEnd,
          events,
          request: request || {
            headers: {
              "x-sync-source": "attendance-sync-worker",
              ...(isBackfill || hasCustomRange ? { "x-sync-mode": "backfill" } : {}),
            },
            ip: null,
          },
        });
        ingestedCount += ingestResult?.results?.length ?? events.length;
      }

      // Advance checkpoint per chunk (never regress checkpoint during an older backfill)
      if (!lastCompletedDate || chunkEnd > lastCompletedDate) {
        lastCompletedDate = chunkEnd;
        await ProviderSyncState.findOneAndUpdate(
          {
            organizationId,
            branchId,
            provider: "eTimeOffice",
            deviceId: checkpointDeviceId,
            streamIdentifier: "realtime",
          },
          {
            $set: {
              lastSuccessfulCheckpoint: lastCompletedDate,
              outcome: chunkEnd < rangeEnd ? "partial" : "completed",
              eventCount: ingestedCount,
              processedCount: ingestedCount,
              syncStatus: chunkEnd < rangeEnd ? "syncing" : "idle",
              lastAttemptedAt: new Date(),
              lastSuccessfulAt: new Date(),
              lastError: null,
            },
          },
          {
            upsert: true,
            returnDocument: "after",
            setDefaultsOnInsert: true,
            runValidators: true,
          },
        );
      }

      chunkStart = addCalendarDays(chunkEnd, 1);
    }

    const finalCheckpoint = lastCompletedDate || rangeEnd;
    const savedSyncState = await ProviderSyncState.findOneAndUpdate(
      {
        organizationId,
        branchId,
        provider: "eTimeOffice",
        deviceId: checkpointDeviceId,
        streamIdentifier: "realtime",
      },
      {
        $set: {
          lastSuccessfulCheckpoint: finalCheckpoint,
          outcome: "completed",
          eventCount: ingestedCount,
          processedCount: ingestedCount,
          syncStatus: "idle",
          lastAttemptedAt: new Date(),
          lastSuccessfulAt: new Date(),
          lastError: null,
        },
      },
      {
        upsert: true,
        returnDocument: "after",
        setDefaultsOnInsert: true,
        runValidators: true,
      },
    );
    if (!savedSyncState) {
      throw new Error("E-TimeOffice checkpoint was not durably recorded.");
    }

    if (dbLockHeld) {
      await releaseBranchSyncLock({
        organizationId,
        branchId,
        owner: lockOwner,
        updates: { syncStatus: "idle", lastSync: new Date(), errorMessage: null },
      });
      dbLockHeld = false;
    } else {
      await ProviderConfiguration.findOneAndUpdate(
        { organizationId, branchId, providerName: "eTimeOffice" },
        { $set: { syncStatus: "idle", lastSync: new Date(), errorMessage: null } },
      );
    }

    return {
      skipped: false,
      source: config.source,
      isBackfill: Boolean(isBackfill || hasCustomRange),
      fetchedCount: ingestedCount,
      ingestedCount,
      summaryRowCount,
      fromDate: rangeStart,
      throughDate: rangeEnd,
    };
  } catch (error) {
    if (dbLockHeld) {
      await releaseBranchSyncLock({
        organizationId,
        branchId,
        owner: lockOwner,
        updates: {
          syncStatus: "error",
          errorMessage: error.message,
          lastErrorAt: new Date(),
        },
      });
    } else {
      await ProviderConfiguration.findOneAndUpdate(
        { organizationId, branchId, providerName: "eTimeOffice" },
        {
          $set: {
            syncStatus: "error",
            errorMessage: error.message,
            lastErrorAt: new Date(),
          },
        },
      ).catch(() => {});
    }
    throw error;
  } finally {
    inFlightBranches.delete(lockKey);
  }
}

/**
 * Poll all active E-TimeOffice branch configurations.
 */
export async function syncAllActiveETimeOfficeBranches() {
  const activeConfigs = await ProviderConfiguration.find({
    providerName: "eTimeOffice",
    isActive: true,
  })
    .select("organizationId branchId")
    .lean();

  const results = [];
  for (const cfg of activeConfigs) {
    try {
      const res = await syncETimeOfficeForBranch({
        organizationId: cfg.organizationId,
        branchId: cfg.branchId,
      });
      results.push({ branchId: cfg.branchId, ok: true, ...res });
    } catch (err) {
      logger.error(
        `[AttendanceSync] E-TimeOffice sync failed for branch ${cfg.branchId}: ${err.message}`,
      );
      results.push({ branchId: cfg.branchId, ok: false, error: err.message });
    }
  }
  return results;
}
