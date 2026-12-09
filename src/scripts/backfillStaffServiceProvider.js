import dns from "node:dns";
import { connectDB } from "../database/db.js";
import { Staff } from "../models/staff/staff.model.js";
import { User } from "../models/users/user.model.js";
import {
  loadStaffUserRoleMap,
  resolveStaffIsServiceProvider,
} from "../utils/staffContext.js";
import mongoose from "mongoose";

// Ensure reliable SRV/DNS resolution for MongoDB Atlas on Windows/local networks
dns.setServers(["8.8.8.8", "1.1.1.1"]);

const isDryRun = process.argv.includes("--dry-run");

async function backfillStaffServiceProvider() {
  await connectDB();
  console.log(
    `[BACKFILL] Connected to MongoDB. Mode: ${isDryRun ? "DRY RUN" : "APPLY"}`,
  );

  const legacyStaff = await Staff.find({
    isServiceProvider: null,
    isDeleted: false,
  })
    .select("_id name designation userId isServiceProvider")
    .lean();

  console.log(
    `[BACKFILL] Found ${legacyStaff.length} staff record(s) with isServiceProvider=null.`,
  );

  if (legacyStaff.length === 0) {
    await mongoose.connection.close();
    return;
  }

  const userRoleMap = await loadStaffUserRoleMap(legacyStaff, User);
  const bulkOps = [];
  let stylistCount = 0;
  let nonStylistCount = 0;

  for (const staff of legacyStaff) {
    const sid = String(staff._id);
    const resolved = resolveStaffIsServiceProvider(
      staff,
      userRoleMap.get(sid) || null,
    );
    if (resolved) stylistCount += 1;
    else nonStylistCount += 1;

    if (isDryRun) {
      console.log(
        `  [DRY-RUN] ${staff.name} (${staff.designation}) -> isServiceProvider=${resolved}`,
      );
    } else {
      bulkOps.push({
        updateOne: {
          filter: { _id: staff._id },
          update: { $set: { isServiceProvider: resolved } },
        },
      });
    }
  }

  if (!isDryRun && bulkOps.length > 0) {
    const res = await Staff.bulkWrite(bulkOps, { ordered: false });
    console.log(
      `[BACKFILL] Updated ${res.modifiedCount} staff record(s). Stylists: ${stylistCount}, Non-stylists: ${nonStylistCount}.`,
    );
  } else {
    console.log(
      `[BACKFILL] Summary (dry-run) -> Stylists: ${stylistCount}, Non-stylists: ${nonStylistCount}.`,
    );
  }

  await mongoose.connection.close();
}

backfillStaffServiceProvider().catch(async (err) => {
  console.error("[BACKFILL] Failed:", err);
  try {
    await mongoose.connection.close();
  } catch {
    // ignore
  }
  process.exit(1);
});
