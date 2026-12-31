import dns from "node:dns";
import dotenv from "dotenv";
import mongoose from "mongoose";

/**
 * DURABLE OPERATOR MIGRATION RECORD / RECOVERY SAFEGUARD
 *
 * Historical note:
 *   The unintended out-of-band index `uniq_unassigned_branch_slot_minutes` was
 *   already removed from `saloon_erp_test.appointments` during Phase 2 on
 *   2026-12-31 and verified absent via read-only inspection in Phase 2.1.
 *
 * Purpose:
 *   Provides a durable, idempotent, dry-run-by-default operator script that
 *   documents the exact index definition and refuses to drop anything unless
 *   the live index matches every identity/safety condition and `--apply` is
 *   explicitly passed.
 *
 * Safety:
 *   - NEVER runs automatically at application startup.
 *   - NEVER calls `syncIndexes()`, `dropIndexes()`, or modifies documents.
 *   - NEVER prints connection strings, credentials, or secrets.
 *   - Shared `saloon_erp_test` is used by both dev and prod — treat all runs
 *     with `--apply` as production-impacting.
 *
 * Usage:
 *   node src/scripts/removeRogueUnassignedSlotIndex.js          # dry-run (default)
 *   node src/scripts/removeRogueUnassignedSlotIndex.js --apply  # apply removal
 */

const ROGUE_INDEX_NAME = "uniq_unassigned_branch_slot_minutes";
const EXPECTED_ROGUE_KEY = { organizationId: 1, branchId: 1, slotMinutes: 1 };
const EXPECTED_ROGUE_PARTIAL_FILTER = {
  isDeleted: false,
  status: { $in: ["scheduled", "in_progress"] },
  staffId: null,
};
const ASSIGNED_INDEX_NAME = "organizationId_1_staffId_1_slotMinutes_1";

export function matchesExpectedRogueIndex(index) {
  if (!index || index.name !== ROGUE_INDEX_NAME) return false;
  return (
    index.unique === true &&
    JSON.stringify(index.key) === JSON.stringify(EXPECTED_ROGUE_KEY) &&
    JSON.stringify(index.partialFilterExpression) ===
      JSON.stringify(EXPECTED_ROGUE_PARTIAL_FILTER)
  );
}

export async function runRemoveRogueUnassignedSlotIndex(options = {}) {
  const apply = options.apply ?? process.argv.includes("--apply");
  const db = mongoose.connection.db;
  const col = db.collection("appointments");

  console.log(`Database: ${db.databaseName}, Collection: ${col.collectionName}`);
  console.log(`Mode: ${apply ? "APPLY" : "DRY-RUN"}`);

  const indexes = await col.indexes();
  const assignedIndex = indexes.find((i) => i.name === ASSIGNED_INDEX_NAME);
  if (!assignedIndex) {
    throw new Error(
      `SAFETY STOP: Expected assigned-staff index '${ASSIGNED_INDEX_NAME}' is missing.`,
    );
  }
  console.log(`Verified assigned-staff index present: ${ASSIGNED_INDEX_NAME}`);

  const rogueIndex = indexes.find((i) => i.name === ROGUE_INDEX_NAME);
  if (!rogueIndex) {
    console.log(
      `Idempotent no-op: '${ROGUE_INDEX_NAME}' is already absent.`,
    );
    return { status: "already_absent", applied: false };
  }

  console.log(`Found index '${ROGUE_INDEX_NAME}': ${JSON.stringify(rogueIndex)}`);
  if (!matchesExpectedRogueIndex(rogueIndex)) {
    throw new Error(
      `SAFETY STOP: '${ROGUE_INDEX_NAME}' does not match the exact expected definition. Refusing to drop.`,
    );
  }

  if (!apply) {
    console.log(
      `[DRY-RUN] Exact match confirmed. Re-run with --apply to drop '${ROGUE_INDEX_NAME}'.`,
    );
    return { status: "would_drop", applied: false };
  }

  await col.dropIndex(ROGUE_INDEX_NAME);
  const postIndexes = await col.indexes();
  const postRogue = postIndexes.find((i) => i.name === ROGUE_INDEX_NAME);
  const postAssigned = postIndexes.find((i) => i.name === ASSIGNED_INDEX_NAME);

  if (postRogue) {
    throw new Error(`POST-CHECK FAILED: '${ROGUE_INDEX_NAME}' still present.`);
  }
  if (JSON.stringify(postAssigned) !== JSON.stringify(assignedIndex)) {
    throw new Error(
      `POST-CHECK FAILED: '${ASSIGNED_INDEX_NAME}' changed unexpectedly.`,
    );
  }

  console.log(
    `Dropped '${ROGUE_INDEX_NAME}' and verified '${ASSIGNED_INDEX_NAME}' is unchanged.`,
  );
  return { status: "dropped", applied: true };
}

if (process.argv[1]?.endsWith("removeRogueUnassignedSlotIndex.js")) {
  try {
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
  } catch {
    // pass
  }
  dotenv.config();
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    console.error("MONGO_URI is required in environment.");
    process.exit(1);
  }
  mongoose
    .connect(mongoUri)
    .then(() => runRemoveRogueUnassignedSlotIndex())
    .then(() => mongoose.disconnect())
    .catch((err) => {
      console.error("Migration script failed:", err.message);
      process.exit(1);
    });
}
