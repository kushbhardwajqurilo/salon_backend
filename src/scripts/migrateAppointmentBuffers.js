/**
 * Idempotent migration script: copy any non-zero legacy `branch.bufferMinutes`
 * into `BranchSettings.appointmentOverrides.bufferMinutes` when no explicit
 * override exists yet.
 *
 * Safe to run multiple times. Never overwrites explicit branch overrides (including 0).
 * Does NOT retroactively rewrite existing Appointment documents.
 *
 * Usage:
 *   node src/scripts/migrateAppointmentBuffers.js
 *   DRY_RUN=1 node src/scripts/migrateAppointmentBuffers.js
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Branch } from "../models/branches/branch.model.js";
import { BranchSettings } from "../models/settings/branchSettings.model.js";

dotenv.config();

const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";

async function run() {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error("MONGO_URI or MONGODB_URI environment variable is required");
  }

  await mongoose.connect(mongoUri);
  console.log(`[migrateAppointmentBuffers] Connected (dryRun=${DRY_RUN})`);

  const branches = await Branch.find({
    bufferMinutes: { $gt: 0 },
  })
    .select("_id organizationId name bufferMinutes")
    .lean();

  let migrated = 0;
  let skipped = 0;

  for (const branch of branches) {
    const existing = await BranchSettings.findOne({
      organizationId: branch.organizationId,
      branchId: branch._id,
    }).lean();

    const currentOverride = existing?.appointmentOverrides?.bufferMinutes;
    if (currentOverride !== undefined && currentOverride !== null) {
      skipped += 1;
      continue;
    }

    if (DRY_RUN) {
      console.log(
        `[DRY_RUN] Would migrate branch "${branch.name}" (${branch._id}) bufferMinutes=${branch.bufferMinutes} -> appointmentOverrides.bufferMinutes`
      );
      migrated += 1;
      continue;
    }

    await BranchSettings.findOneAndUpdate(
      { organizationId: branch.organizationId, branchId: branch._id },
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
    migrated += 1;
    console.log(
      `[migrateAppointmentBuffers] Migrated branch "${branch.name}" (${branch._id}): ${branch.bufferMinutes}m`
    );
  }

  console.log(
    `[migrateAppointmentBuffers] Done. migrated=${migrated}, skipped=${skipped}, totalNonZeroBranches=${branches.length}`
  );
  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error("[migrateAppointmentBuffers] Failed:", err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
