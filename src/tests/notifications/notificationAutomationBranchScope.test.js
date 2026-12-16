import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
  listAutomations,
  createAutomationHandler,
  toggleAutomationHandler,
  updateAutomationScheduleHandler,
  deleteAutomationHandler,
} from "../../controllers/notifications/notification.controller.js";
import { NotificationAutomation } from "../../models/notifications/notificationAutomation.model.js";

describe("Notification Automation Branch-Scope Authorization", () => {
  const orgId = "org-1";
  const branchA = "branch-a";
  const branchB = "branch-b";
  const userId = "user-1";

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it("listAutomations scopes to req.branchId when present and org-wide when absent", async () => {
    const leanMock = jest.fn().mockResolvedValue([]);
    const sortMock = jest.fn().mockReturnValue({ lean: leanMock });
    const findSpy = jest.spyOn(NotificationAutomation, "find").mockReturnValue({ sort: sortMock });

    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };

    await listAutomations({ organizationId: orgId, branchId: branchA }, res, jest.fn());
    expect(findSpy).toHaveBeenCalledWith({ organizationId: orgId, branchId: branchA });

    await listAutomations({ organizationId: orgId, branchId: null }, res, jest.fn());
    expect(findSpy).toHaveBeenCalledWith({ organizationId: orgId });
  });

  it("createAutomationHandler blocks branch-restricted users without req.branchId (403)", async () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await createAutomationHandler(
      {
        organizationId: orgId,
        branchId: null,
        user: { id: userId, role: "manager", hasOrgWideAccess: false },
        body: { name: "Reminder", triggerType: "event", eventType: "APPT", channel: "sms", branchId: branchB },
      },
      res,
      jest.fn()
    );
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("toggle, schedule, and delete reject Branch B automations with 404 when req.branchId is Branch A", async () => {
    const findOneSpy = jest.spyOn(NotificationAutomation, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await toggleAutomationHandler(
      { params: { id: "auto-b" }, organizationId: orgId, branchId: branchA, user: { id: userId }, body: { isEnabled: false } },
      res,
      jest.fn()
    );
    expect(findOneSpy).toHaveBeenCalledWith({ _id: "auto-b", organizationId: orgId, branchId: branchA });
    expect(res.status).toHaveBeenCalledWith(404);

    await updateAutomationScheduleHandler(
      { params: { id: "auto-b" }, organizationId: orgId, branchId: branchA, user: { id: userId }, body: { scheduleCron: "0 9 * * *" } },
      res,
      jest.fn()
    );
    expect(res.status).toHaveBeenCalledWith(404);

    await deleteAutomationHandler(
      { params: { id: "auto-b" }, organizationId: orgId, branchId: branchA, user: { id: userId } },
      res,
      jest.fn()
    );
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
