/**
 * Idempotent migration script: copy any non-zero legacy `branch.bufferMinutes`
 * into `BranchSettings.appointmentOverrides.bufferMinutes` when no explicit
 * override exists yet.
 *
 * Safety:
 * - Dry-run by default: NO database writes unless `--apply` is explicitly supplied.
 * - `DRY_RUN=1` / `DRY_RUN=true` remain dry-run; combining with `--apply` is rejected.
 * - `DRY_RUN=0` does NOT enable apply mode.
 * - Unknown CLI arguments fail closed before connecting to MongoDB.
 * - Never overwrites explicit branch overrides (including 0).
 * - Does NOT retroactively rewrite existing Appointment documents.
 *
 * Usage:
 *   node src/scripts/migrateAppointmentBuffers.js          # dry-run (default)
 *   node src/scripts/migrateAppointmentBuffers.js --apply  # apply writes
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Branch } from "../models/branches/branch.model.js";
import { BranchSettings } from "../models/settings/branchSettings.model.js";

const ALLOWED_FLAGS = new Set(["--apply", "--dry-run"]);

export function parseMigrationArgs(argv = process.argv.slice(2), env = process.env) {
  let hasApply = false;
  let hasDryRunFlag = false;

  for (const arg of argv) {
    if (!ALLOWED_FLAGS.has(arg)) {
      throw new Error(`Unknown CLI argument: '${arg}'. Supported flags: --apply, --dry-run`);
    }
    if (arg === "--apply") hasApply = true;
    if (arg === "--dry-run") hasDryRunFlag = true;
  }

  const dryRunEnv = env?.DRY_RUN;
  const envForcesDryRun = dryRunEnv === "1" || dryRunEnv === "true";

  if (hasApply && (hasDryRunFlag || envForcesDryRun)) {
    throw new Error(
      "Conflicting options: --apply cannot be combined with --dry-run or DRY_RUN=1/true."
    );
  }

  // Only explicit --apply enables writes; DRY_RUN=0 does NOT enable apply mode.
  return {
    apply: hasApply,
    dryRun: !hasApply,
  };
}

export async function run(options = {}) {
  const { apply, dryRun } =
    options.apply !== undefined
      ? { apply: Boolean(options.apply), dryRun: !options.apply }
      : parseMigrationArgs(options.argv, options.env);

  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!options.skipConnect) {
    if (!mongoUri) {
      throw new Error("MONGO_URI or MONGODB_URI environment variable is required");
    }
    await mongoose.connect(mongoUri);
  }

  console.log(
    apply
      ? "[migrateAppointmentBuffers] APPLY MODE — DATABASE WRITES ENABLED (--apply supplied)"
      : "[migrateAppointmentBuffers] DRY RUN — NO DATABASE WRITES"
  );

  const branches = await Branch.find({
    bufferMinutes: { $gt: 0 },
  })
    .select("_id organizationId name bufferMinutes")
    .lean();

  let matched = 0;
  let migrated = 0;
  let skipped = 0;
  let skippedInvalid = 0;
  let failed = 0;

  for (const branch of branches) {
    if (typeof branch.bufferMinutes !== "number" || !Number.isFinite(branch.bufferMinutes) || branch.bufferMinutes <= 0) {
      skippedInvalid += 1;
      continue;
    }

    matched += 1;

    try {
      const existing = await BranchSettings.findOne({
        organizationId: branch.organizationId,
        branchId: branch._id,
      }).lean();

      const currentOverride = existing?.appointmentOverrides?.bufferMinutes;
      if (currentOverride !== undefined && currentOverride !== null) {
        skipped += 1;
        continue;
      }

      if (dryRun) {
        console.log(
          `[DRY_RUN] Would migrate branch "${branch.name}" (${branch._id}) bufferMinutes=${branch.bufferMinutes} -> appointmentOverrides.bufferMinutes`
        );
        migrated += 1;
        continue;
      }

      // Atomic conditional guard so an explicit override (including 0) written
      // concurrently cannot be overwritten.
      const res = await BranchSettings.updateOne(
        {
          organizationId: branch.organizationId,
          branchId: branch._id,
          $or: [
            { "appointmentOverrides.bufferMinutes": { $exists: false } },
            { "appointmentOverrides.bufferMinutes": null },
          ],
        },
        {
          $set: {
            "appointmentOverrides.bufferMinutes": branch.bufferMinutes,
          },
          $setOnInsert: {
            organizationId: branch.organizationId,
            branchId: branch._id,
          },
        },
        { upsert: true }
      );

      if (res?.matchedCount === 0 && !res?.upsertedCount) {
        skipped += 1;
        continue;
      }

      migrated += 1;
      console.log(
        `[migrateAppointmentBuffers] Migrated branch "${branch.name}" (${branch._id}): ${branch.bufferMinutes}m`
      );
    } catch (err) {
      const keyPattern = err?.keyPattern;
      const isBranchSettingsUniqueRace =
        err?.code === 11000 &&
        keyPattern !== null &&
        typeof keyPattern === "object" &&
        Object.keys(keyPattern).length === 2 &&
        keyPattern.organizationId === 1 &&
        keyPattern.branchId === 1;
      if (isBranchSettingsUniqueRace) {
        // Concurrent writer created BranchSettings or set an explicit override
        // between findOne and conditional updateOne(upsert: true). Safe no-op.
        skipped += 1;
        console.log(
          `[migrateAppointmentBuffers] Skipped concurrent duplicate-key race for branch "${branch.name}" (${branch._id})`
        );
        continue;
      }
      failed += 1;
      console.error(
        `[migrateAppointmentBuffers] Failed for branch "${branch.name}" (${branch._id}): ${err.message}`
      );
    }
  }

  console.log(
    `[migrateAppointmentBuffers] Done. mode=${apply ? "APPLY" : "DRY-RUN"}, matched=${matched}, ${dryRun ? "wouldUpdate" : "updated"}=${migrated}, skippedExisting=${skipped}, skippedInvalid=${skippedInvalid}, failed=${failed}`
  );

  if (!options.skipConnect) {
    await mongoose.disconnect();
  }

  return {
    mode: apply ? "APPLY" : "DRY-RUN",
    matched,
    migrated,
    skipped,
    skippedInvalid,
    failed,
  };
}

if (process.argv[1]?.endsWith("migrateAppointmentBuffers.js")) {
  dotenv.config();
  run().catch(async (err) => {
    console.error("[migrateAppointmentBuffers] Failed:", err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}
