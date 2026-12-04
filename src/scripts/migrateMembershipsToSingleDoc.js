import mongoose from "mongoose";
import { CustomerMembership } from "../models/memberships/customerMembership.model.js";

/**
 * Idempotent migration script to consolidate multi-document membershipPurchaseId
 * groups into a single CustomerMembership document with embedded `members[]`.
 */
export async function migrateMembershipsToSingleDoc() {
  const groups = await CustomerMembership.aggregate([
    { $match: { isDeleted: false, membershipPurchaseId: { $ne: null } } },
    { $group: { _id: "$membershipPurchaseId", ids: { $push: "$_id" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]);

  let migratedGroups = 0;

  for (const group of groups) {
    const docs = await CustomerMembership.find({
      membershipPurchaseId: group._id,
      isDeleted: false,
    }).sort({ createdAt: 1 });

    if (docs.length <= 1) continue;

    // Prefer the doc where customerId === payerCustomerId as the primary root doc
    const primaryDoc =
      docs.find(
        (d) =>
          d.payerCustomerId &&
          d.customerId &&
          d.payerCustomerId.toString() === d.customerId.toString()
      ) || docs[0];

    const mergedMembers = docs.map((d) => ({
      customerId: d.customerId,
      status: d.status,
      isPrimary:
        d.payerCustomerId &&
        d.customerId &&
        d.payerCustomerId.toString() === d.customerId.toString(),
      permittedBranchIds: d.permittedBranchIds || [],
      benefits: d.planSnapshot?.benefits || undefined,
      notes: d.notes || "",
    }));

    primaryDoc.members = mergedMembers;
    await primaryDoc.save();

    const siblingIds = docs
      .filter((d) => d._id.toString() !== primaryDoc._id.toString())
      .map((d) => d._id);

    if (siblingIds.length > 0) {
      await CustomerMembership.updateMany(
        { _id: { $in: siblingIds } },
        { $set: { isDeleted: true, deletedAt: new Date() } }
      );
    }

    migratedGroups++;
  }

  return { migratedGroups };
}

if (process.argv[1]?.endsWith("migrateMembershipsToSingleDoc.js")) {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) {
    console.error("Missing MONGODB_URI or MONGO_URI");
    process.exit(1);
  }
  mongoose
    .connect(uri)
    .then(async () => {
      const result = await migrateMembershipsToSingleDoc();
      console.log("Migration complete:", result);
      await mongoose.disconnect();
    })
    .catch((err) => {
      console.error("Migration failed:", err);
      process.exit(1);
    });
}
