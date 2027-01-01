import { describe, expect, it, beforeEach, jest } from "@jest/globals";
import mongoose from "mongoose";
import { Branch } from "../../models/branches/branch.model.js";
import { BranchSettings } from "../../models/settings/branchSettings.model.js";
import { parseMigrationArgs, run } from "../../scripts/migrateAppointmentBuffers.js";

describe("migrateAppointmentBuffers safety & preservation", () => {
  const orgA = new mongoose.Types.ObjectId();
  const branchA1 = new mongoose.Types.ObjectId();
  const branchA2 = new mongoose.Types.ObjectId();
  const branchA3 = new mongoose.Types.ObjectId();
  const branchA4 = new mongoose.Types.ObjectId();

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  describe("parseMigrationArgs", () => {
    it("defaults to dry-run with no args or DRY_RUN=0/1/true/--dry-run", () => {
      expect(parseMigrationArgs([], {})).toEqual({ apply: false, dryRun: true });
      expect(parseMigrationArgs(["--dry-run"], {})).toEqual({ apply: false, dryRun: true });
      expect(parseMigrationArgs([], { DRY_RUN: "1" })).toEqual({ apply: false, dryRun: true });
      expect(parseMigrationArgs([], { DRY_RUN: "true" })).toEqual({ apply: false, dryRun: true });
      expect(parseMigrationArgs([], { DRY_RUN: "0" })).toEqual({ apply: false, dryRun: true });
    });

    it("enables apply mode only when --apply is explicitly supplied", () => {
      expect(parseMigrationArgs(["--apply"], {})).toEqual({ apply: true, dryRun: false });
    });

    it("fails closed on conflicting flags and unknown arguments", () => {
      expect(() => parseMigrationArgs(["--apply", "--dry-run"], {})).toThrow(/Conflicting/);
      expect(() => parseMigrationArgs(["--apply"], { DRY_RUN: "1" })).toThrow(/Conflicting/);
      expect(() => parseMigrationArgs(["--apply"], { DRY_RUN: "true" })).toThrow(/Conflicting/);
      expect(() => parseMigrationArgs(["--unknown"], {})).toThrow(/Unknown CLI argument/);
    });
  });

  describe("run() behavior with mocked models", () => {
    const mockBranches = (docs) => {
      jest.spyOn(Branch, "find").mockReturnValue({
        select: () => ({
          lean: async () => docs,
        }),
      });
    };

    it("performs zero DB writes in default dry-run mode and reports accurate counts", async () => {
      mockBranches([
        { _id: branchA1, organizationId: orgA, name: "Missing", bufferMinutes: 15 },
        { _id: branchA2, organizationId: orgA, name: "ExplicitZero", bufferMinutes: 15 },
        { _id: branchA3, organizationId: orgA, name: "Invalid", bufferMinutes: -5 },
      ]);
      jest.spyOn(BranchSettings, "findOne").mockImplementation((query) => ({
        lean: async () =>
          query.branchId.equals(branchA2)
            ? { appointmentOverrides: { bufferMinutes: 0 } }
            : null,
      }));
      const updateSpy = jest.spyOn(BranchSettings, "updateOne");

      const res = await run({ argv: [], env: {}, skipConnect: true });
      expect(res).toEqual({
        mode: "DRY-RUN",
        matched: 2,
        migrated: 1,
        skipped: 1,
        skippedInvalid: 1,
        failed: 0,
      });
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it("applies migration only to missing/null overrides, preserves 0 and nonzero, and stays org/branch scoped", async () => {
      mockBranches([
        { _id: branchA1, organizationId: orgA, name: "Missing", bufferMinutes: 15 },
        { _id: branchA2, organizationId: orgA, name: "NullOverride", bufferMinutes: 20 },
        { _id: branchA3, organizationId: orgA, name: "ExplicitZero", bufferMinutes: 15 },
        { _id: branchA4, organizationId: orgA, name: "NonZero", bufferMinutes: 15 },
      ]);
      jest.spyOn(BranchSettings, "findOne").mockImplementation((query) => ({
        lean: async () => {
          if (query.branchId.equals(branchA1)) return null;
          if (query.branchId.equals(branchA2)) return { appointmentOverrides: { bufferMinutes: null } };
          if (query.branchId.equals(branchA3)) return { appointmentOverrides: { bufferMinutes: 0 } };
          return { appointmentOverrides: { bufferMinutes: 10 } };
        },
      }));
      const updateSpy = jest.spyOn(BranchSettings, "updateOne").mockResolvedValue({ matchedCount: 1, upsertedCount: 0 });

      const res = await run({ apply: true, skipConnect: true });
      expect(res).toEqual({
        mode: "APPLY",
        matched: 4,
        migrated: 2,
        skipped: 2,
        skippedInvalid: 0,
        failed: 0,
      });
      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(updateSpy.mock.calls[0][0]).toMatchObject({
        organizationId: orgA,
        branchId: branchA1,
        $or: [
          { "appointmentOverrides.bufferMinutes": { $exists: false } },
          { "appointmentOverrides.bufferMinutes": null },
        ],
      });
      expect(updateSpy.mock.calls[1][0]).toMatchObject({
        organizationId: orgA,
        branchId: branchA2,
      });
    });

    it("treats expected { organizationId: 1, branchId: 1 } E11000 race as skipped", async () => {
      mockBranches([{ _id: branchA1, organizationId: orgA, name: "Race", bufferMinutes: 15 }]);
      jest.spyOn(BranchSettings, "findOne").mockReturnValue({ lean: async () => null });
      const dupErr = Object.assign(new Error("E11000 duplicate key"), {
        code: 11000,
        keyPattern: { organizationId: 1, branchId: 1 },
      });
      jest.spyOn(BranchSettings, "updateOne").mockRejectedValue(dupErr);

      const res = await run({ apply: true, skipConnect: true });
      expect(res).toEqual({
        mode: "APPLY",
        matched: 1,
        migrated: 0,
        skipped: 1,
        skippedInvalid: 0,
        failed: 0,
      });
    });

    it("does NOT silently skip an unrelated E11000 error with a different keyPattern", async () => {
      mockBranches([{ _id: branchA1, organizationId: orgA, name: "UnrelatedDup", bufferMinutes: 15 }]);
      jest.spyOn(BranchSettings, "findOne").mockReturnValue({ lean: async () => null });
      const dupErr = Object.assign(new Error("E11000 duplicate key"), {
        code: 11000,
        keyPattern: { otherField: 1 },
      });
      jest.spyOn(BranchSettings, "updateOne").mockRejectedValue(dupErr);

      const res = await run({ apply: true, skipConnect: true });
      expect(res).toEqual({
        mode: "APPLY",
        matched: 1,
        migrated: 0,
        skipped: 0,
        skippedInvalid: 0,
        failed: 1,
      });
    });

    it("is idempotent across repeated apply runs", async () => {
      let stored = null;
      mockBranches([{ _id: branchA1, organizationId: orgA, name: "Idempotent", bufferMinutes: 15 }]);
      jest.spyOn(BranchSettings, "findOne").mockImplementation(() => ({
        lean: async () => stored,
      }));
      const updateSpy = jest.spyOn(BranchSettings, "updateOne").mockImplementation(async (_q, u) => {
        stored = { appointmentOverrides: { bufferMinutes: u.$set["appointmentOverrides.bufferMinutes"] } };
        return { matchedCount: 0, upsertedCount: 1 };
      });

      const first = await run({ apply: true, skipConnect: true });
      const second = await run({ apply: true, skipConnect: true });
      expect(first).toEqual({ mode: "APPLY", matched: 1, migrated: 1, skipped: 0, skippedInvalid: 0, failed: 0 });
      expect(second).toEqual({ mode: "APPLY", matched: 1, migrated: 0, skipped: 1, skippedInvalid: 0, failed: 0 });
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });

    it("counts non-E11000 write errors as failed and never as updated", async () => {
      mockBranches([{ _id: branchA1, organizationId: orgA, name: "WriteErr", bufferMinutes: 15 }]);
      jest.spyOn(BranchSettings, "findOne").mockReturnValue({ lean: async () => null });
      jest.spyOn(BranchSettings, "updateOne").mockRejectedValue(new Error("network timeout"));

      const res = await run({ apply: true, skipConnect: true });
      expect(res).toEqual({
        mode: "APPLY",
        matched: 1,
        migrated: 0,
        skipped: 0,
        skippedInvalid: 0,
        failed: 1,
      });
    });

    it("fails closed before calling mongoose.connect on invalid or contradictory arguments", async () => {
      const connectSpy = jest.spyOn(mongoose, "connect");
      await expect(run({ argv: ["--apply", "--dry-run"], env: {} })).rejects.toThrow(/Conflicting/);
      await expect(run({ argv: ["--bogus"], env: {} })).rejects.toThrow(/Unknown CLI argument/);
      expect(connectSpy).not.toHaveBeenCalled();
    });

    it("creates a schema-valid BranchSettings document when upserting a missing document", () => {
      const doc = new BranchSettings({
        organizationId: orgA,
        branchId: branchA1,
        appointmentOverrides: { bufferMinutes: 15 },
      });
      expect(doc.validateSync()).toBeUndefined();
      expect(doc.organizationId.equals(orgA)).toBe(true);
      expect(doc.branchId.equals(branchA1)).toBe(true);
      expect(doc.appointmentOverrides.bufferMinutes).toBe(15);
      expect(doc.weeklyOffDays).toBeNull();
      expect(doc.appointmentOverrides.allowWalkIns).toBeNull();
    });

    it("counts a conditional update returning matchedCount=0 and upsertedCount=0 as skipped", async () => {
      mockBranches([{ _id: branchA1, organizationId: orgA, name: "ConcurrentSkip", bufferMinutes: 15 }]);
      jest.spyOn(BranchSettings, "findOne").mockReturnValue({ lean: async () => null });
      jest.spyOn(BranchSettings, "updateOne").mockResolvedValue({ matchedCount: 0, upsertedCount: 0 });

      const res = await run({ apply: true, skipConnect: true });
      expect(res).toEqual({
        mode: "APPLY",
        matched: 1,
        migrated: 0,
        skipped: 1,
        skippedInvalid: 0,
        failed: 0,
      });
    });
  });
});
