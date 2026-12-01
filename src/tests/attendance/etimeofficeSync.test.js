import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockConfigurationFind = jest.fn();
const mockConfigurationFindOne = jest.fn();
const mockConfigurationUpdate = jest.fn();
const mockSyncStateFindOne = jest.fn();
const mockSyncStateUpdate = jest.fn();
const mockBranchFindOne = jest.fn();
const mockDecryptCredentials = jest.fn();
const mockIngestProviderEvents = jest.fn();

jest.unstable_mockModule("../../models/attendance/ProviderConfiguration.model.js", () => ({
  ProviderConfiguration: {
    find: mockConfigurationFind,
    findOne: mockConfigurationFindOne,
    findOneAndUpdate: mockConfigurationUpdate,
  },
}));
jest.unstable_mockModule("../../models/attendance/ProviderSyncState.model.js", () => ({
  ProviderSyncState: {
    findOne: mockSyncStateFindOne,
    findOneAndUpdate: mockSyncStateUpdate,
  },
}));
jest.unstable_mockModule("../../models/branches/branch.model.js", () => ({
  Branch: { findOne: mockBranchFindOne },
}));
jest.unstable_mockModule("../../utils/encryption.js", () => ({
  decryptCredentials: mockDecryptCredentials,
}));
jest.unstable_mockModule("../../utils/logger.js", () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));
jest.unstable_mockModule("../../services/attendance/attendance.service.js", () => ({
  ingestProviderEvents: mockIngestProviderEvents,
}));

const {
  parseETimeOfficeDate,
  syncAllActiveETimeOfficeBranches,
} = await import("../../services/attendance/etimeoffice.service.js");

describe("E-TimeOffice scheduled sync", () => {
  const organizationId = "org-1";
  const branchId = "branch-1";
  let fetchSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date("2026-12-01T06:00:00.000Z"));
    const activeConfigQuery = {
      select: jest.fn(),
      lean: jest.fn().mockResolvedValue([{ organizationId, branchId }]),
    };
    activeConfigQuery.select.mockReturnValue(activeConfigQuery);
    mockConfigurationFind.mockReturnValue(activeConfigQuery);
    mockConfigurationFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        isActive: true,
        endpointUrl: "https://example.test/api",
        credentials: {},
      }),
    });
    mockBranchFindOne.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({ timezone: "Asia/Kolkata" }),
    });
    mockDecryptCredentials.mockReturnValue({
      corporateId: "corporate",
      username: "user",
      password: "password",
    });
    mockSyncStateFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        lastSuccessfulCheckpoint: "2026-12-01",
      }),
    });
    mockSyncStateUpdate.mockResolvedValue({ _id: "sync-state" });
    mockConfigurationUpdate.mockResolvedValue({});
    mockIngestProviderEvents.mockResolvedValue({ processedCount: 0 });
    fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ InOutPunchData: [], Error: false, Msg: "Success" }),
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    jest.useRealTimers();
  });

  it("uses documented daily summaries and persists a branch-local date checkpoint", async () => {
    const results = await syncAllActiveETimeOfficeBranches();

    expect(mockConfigurationFind).toHaveBeenCalledWith({
      providerName: "eTimeOffice",
      isActive: true,
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      branchId,
      ok: true,
      fetchedCount: 0,
      fromDate: "2026-12-01",
      throughDate: "2026-12-01",
    });
    const requestUrl = new URL(fetchSpy.mock.calls[0][0]);
    expect(requestUrl.pathname).toBe("/api/DownloadInOutPunchData");
    expect(requestUrl.searchParams.get("Empcode")).toBe("ALL");
    expect(requestUrl.searchParams.get("FromDate")).toBe("01/12/2026");
    expect(requestUrl.searchParams.get("ToDate")).toBe("01/12/2026");
    expect(mockSyncStateFindOne).toHaveBeenCalledWith({
      organizationId,
      branchId,
      provider: "eTimeOffice",
      deviceId: "etimeoffice-api-branch-1",
      streamIdentifier: "realtime",
    });
    expect(mockSyncStateUpdate).toHaveBeenCalledWith(
      {
        organizationId,
        branchId,
        provider: "eTimeOffice",
        deviceId: "etimeoffice-api-branch-1",
        streamIdentifier: "realtime",
      },
      {
        $set: expect.objectContaining({
          lastSuccessfulCheckpoint: "2026-12-01",
          outcome: "completed",
          syncStatus: "idle",
        }),
      },
      expect.objectContaining({ upsert: true, runValidators: true }),
    );
  });

  it("uses a distinct checkpoint device key for every branch in one organization", async () => {
    const activeConfigQuery = {
      select: jest.fn(),
      lean: jest.fn().mockResolvedValue([
        { organizationId, branchId: "branch-1" },
        { organizationId, branchId: "branch-2" },
      ]),
    };
    activeConfigQuery.select.mockReturnValue(activeConfigQuery);
    mockConfigurationFind.mockReturnValue(activeConfigQuery);

    const results = await syncAllActiveETimeOfficeBranches();

    expect(results).toHaveLength(2);
    expect(results.every(({ ok }) => ok)).toBe(true);
    expect(mockSyncStateUpdate.mock.calls.map(([filter]) => filter.deviceId)).toEqual([
      "etimeoffice-api-branch-1",
      "etimeoffice-api-branch-2",
    ]);
  });

  it("does not advance its date checkpoint when the provider rejects a summary request", async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ Error: true, Msg: "Invalid date range" }),
    });

    const results = await syncAllActiveETimeOfficeBranches();

    expect(results[0]).toMatchObject({
      branchId,
      ok: false,
      error: "E-TimeOffice API returned error: Invalid date range",
    });
    expect(mockSyncStateUpdate).not.toHaveBeenCalled();
  });

  it("rechecks the last successful local date and catches up through today", async () => {
    mockSyncStateFindOne.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({
        lastSuccessfulCheckpoint: "2026-11-30",
      }),
    });

    const results = await syncAllActiveETimeOfficeBranches();

    expect(results[0]).toMatchObject({
      ok: true,
      fromDate: "2026-11-30",
      throughDate: "2026-12-01",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls.map(([url]) => new URL(url).searchParams.get("FromDate")))
      .toEqual(["30/11/2026", "01/12/2026"]);
    expect(mockSyncStateUpdate.mock.calls[0][1].$set.lastSuccessfulCheckpoint)
      .toBe("2026-12-01");
  });

  it("does not ingest malformed punch times as if they were current punches", async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        InOutPunchData: [{
          Empcode: "EMP-1",
          DateString: "01/12/2026",
          INTime: "not-a-time",
          OUTTime: "--:--",
        }],
        Error: false,
      }),
    });

    const results = await syncAllActiveETimeOfficeBranches();

    expect(results[0]).toMatchObject({
      branchId,
      ok: false,
      error: "E-TimeOffice returned an invalid INTime for employee EMP-1 on 2026-12-01.",
    });
    expect(mockIngestProviderEvents).not.toHaveBeenCalled();
    expect(mockSyncStateUpdate).not.toHaveBeenCalled();
  });

  it("converts summary IN/OUT times into mapped events on the shared logical device", async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        InOutPunchData: [
          {
            Empcode: "EMP-1",
            DateString: "01/12/2026",
            INTime: "09:00",
            OUTTime: "18:00",
          },
          {
            Empcode: "EMP-2",
            DateString: "01/12/2026",
            INTime: "09:15",
            OUTTime: "--:--",
          },
        ],
        Error: false,
      }),
    });
    mockIngestProviderEvents.mockImplementation(async ({ events }) => ({
      results: events,
    }));

    const results = await syncAllActiveETimeOfficeBranches();

    expect(results[0]).toMatchObject({ ok: true, fetchedCount: 3, ingestedCount: 3 });
    expect(mockIngestProviderEvents).toHaveBeenCalledTimes(1);
    const ingested = mockIngestProviderEvents.mock.calls[0][0].events;
    expect(ingested.map(({ deviceId, punchType }) => [deviceId, punchType])).toEqual([
      ["default", "in"],
      ["default", "out"],
      ["default", "in"],
    ]);
    expect(ingested.map(({ punchTime }) => punchTime)).toEqual([
      "2026-12-01T03:30:00.000Z",
      "2026-12-01T12:30:00.000Z",
      "2026-12-01T03:45:00.000Z",
    ]);
  });

  it("rejects malformed or impossible E-TimeOffice dates", () => {
    expect(parseETimeOfficeDate("01/12/2026 09:30:00", "Asia/Kolkata").toISOString())
      .toBe("2026-12-01T04:00:00.000Z");
    expect(parseETimeOfficeDate("31/02/2026 09:30:00", "Asia/Kolkata")).toBeNull();
    expect(parseETimeOfficeDate("not-a-date", "Asia/Kolkata")).toBeNull();
  });
});
