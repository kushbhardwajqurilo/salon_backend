import dns from "node:dns";
import mongoose from "mongoose";
import dotenv from "dotenv";

// Ensure public DNS fallback for MongoDB Atlas SRV lookups on local environments
try {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
} catch {
  // Ignore if DNS override is unsupported
}

dotenv.config();

import { SubscriptionUsage } from "../models/subscriptions/subscriptionUsage.model.js";
import { Appointment } from "../models/appointments/appointment.model.js";

/**
 * Replaces the legacy SubscriptionUsage unique index on { appointmentId, appointmentServiceId }
 * with a partial unique index scoped to active (isReversed: false) records, and backfills
 * missing subscriptionUsageId references on Appointment.services where isRedeemedViaSubscription=true.
 *
 * Usage:
 *   node src/scripts/fixSubscriptionUsageIndex.js [--dry-run]
 */
async function fixSubscriptionUsageIndex() {
  const isDryRun = process.argv.includes("--dry-run");
  const uri = process.env.MONGO_URI;
  if (!uri) {
    throw new Error("MONGO_URI is missing from environment.");
  }

  console.log(`Connecting to MongoDB... (dryRun=${isDryRun})`);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  console.log(`Connected to database: ${db.databaseName}`);

  const usageCol = db.collection("subscriptionusages");
  const indexes = await usageCol.indexes();
  const targetIndex = indexes.find(
    (idx) => idx.name === "appointmentId_1_appointmentServiceId_1",
  );

  const hasCorrectPartialFilter =
    targetIndex &&
    targetIndex.unique === true &&
    targetIndex.partialFilterExpression?.isReversed === false &&
    targetIndex.partialFilterExpression?.appointmentServiceId?.$type ===
      "objectId";

  // Pre-flight check: ensure no duplicate active (isReversed: false) usages exist
  const activeDuplicates = await usageCol
    .aggregate([
      {
        $match: {
          appointmentServiceId: { $type: "objectId" },
          isReversed: { $ne: true },
        },
      },
      {
        $group: {
          _id: {
            appointmentId: "$appointmentId",
            appointmentServiceId: "$appointmentServiceId",
          },
          count: { $sum: 1 },
          ids: { $push: "$_id" },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();

  console.log(
    `Pre-flight active duplicate check: ${activeDuplicates.length} collision(s) found.`,
  );
  if (activeDuplicates.length > 0) {
    console.error("Active duplicates detected:", JSON.stringify(activeDuplicates, null, 2));
    throw new Error("Cannot deploy partial unique index while active duplicates exist.");
  }

  if (hasCorrectPartialFilter) {
    console.log(
      "Index appointmentId_1_appointmentServiceId_1 already has partialFilterExpression { appointmentServiceId: { $type: 'objectId' }, isReversed: false }.",
    );
  } else {
    console.log("Current target index:", JSON.stringify(targetIndex || null));
    if (!isDryRun) {
      if (targetIndex) {
        console.log("Dropping legacy index appointmentId_1_appointmentServiceId_1...");
        await usageCol.dropIndex("appointmentId_1_appointmentServiceId_1");
      }
      console.log("Syncing SubscriptionUsage indexes from schema...");
      await SubscriptionUsage.syncIndexes();
      const updatedIndexes = await usageCol.indexes();
      const verifiedIndex = updatedIndexes.find(
        (idx) => idx.name === "appointmentId_1_appointmentServiceId_1",
      );
      console.log("Verified updated index:", JSON.stringify(verifiedIndex));
    }
  }

  // Backfill legacy Appointment.services where isRedeemedViaSubscription=true and subscriptionUsageId=null
  const appointmentsNeedingBackfill = await Appointment.find({
    "services.isRedeemedViaSubscription": true,
    "services.subscriptionUsageId": null,
  });

  console.log(
    `Found ${appointmentsNeedingBackfill.length} appointment(s) with isRedeemedViaSubscription=true and subscriptionUsageId=null.`,
  );

  let updatedAppointments = 0;
  let updatedServiceLines = 0;

  for (const apt of appointmentsNeedingBackfill) {
    const activeUsages = await SubscriptionUsage.find({
      organizationId: apt.organizationId,
      appointmentId: apt._id,
      appointmentServiceId: { $ne: null },
      isReversed: { $ne: true },
      isDeleted: false,
    }).lean();

    const usageByServiceLineId = new Map(
      activeUsages.map((u) => [u.appointmentServiceId.toString(), u]),
    );

    let aptModified = false;
    for (const s of apt.services || []) {
      if (s.isRedeemedViaSubscription && !s.subscriptionUsageId && s._id) {
        const matchedUsage = usageByServiceLineId.get(s._id.toString());
        if (matchedUsage) {
          s.subscriptionUsageId = matchedUsage._id;
          if (!s.appliedSubscriptionId) {
            s.appliedSubscriptionId = matchedUsage.subscriptionId;
          }
          aptModified = true;
          updatedServiceLines++;
        }
      }
    }

    if (aptModified) {
      updatedAppointments++;
      if (!isDryRun) {
        await Appointment.updateOne(
          { _id: apt._id },
          { $set: { services: apt.services } },
        );
      }
      console.log(
        `${isDryRun ? "[DRY-RUN] Would backfill" : "Backfilled"} appointment ${apt.appointmentCode} (${apt._id})`,
      );
    }
  }

  console.log(
    `Backfill summary: ${updatedAppointments} appointment(s), ${updatedServiceLines} service line(s) ${isDryRun ? "pending" : "updated"}.`,
  );

  await mongoose.disconnect();
}

fixSubscriptionUsageIndex().catch(async (err) => {
  console.error("Migration failed:", err);
  if (mongoose.connection.readyState === 1) {
    await mongoose.disconnect();
  }
  process.exit(1);
});
