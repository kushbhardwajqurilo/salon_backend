import { afterEach, describe, expect, it, jest } from "@jest/globals";

const mockSyncAllActiveBranches = jest.fn();

jest.unstable_mockModule("../../services/attendance/etimeoffice.service.js", () => ({
  syncAllActiveETimeOfficeBranches: mockSyncAllActiveBranches,
}));
jest.unstable_mockModule("../../utils/logger.js", () => ({
  logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

const { startAttendanceSyncWorker, stopAttendanceSyncWorker } = await import(
  "../../workers/attendanceSync.worker.js"
);

describe("Attendance sync worker", () => {
  afterEach(async () => {
    await stopAttendanceSyncWorker();
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it("runs its first provider sweep immediately when started", () => {
    jest.useFakeTimers();
    mockSyncAllActiveBranches.mockResolvedValue([]);

    startAttendanceSyncWorker();

    expect(mockSyncAllActiveBranches).toHaveBeenCalledTimes(1);
  });
});
