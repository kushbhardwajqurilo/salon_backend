import { jest } from "@jest/globals";
import express from "express";
import request from "supertest";
import { authorize } from "../../middleware/rbac.js";
import { AuditLogService } from "../../services/audit/auditLog.service.js";
import { globalErrorHandler } from "../../utils/errors.js";
import { redis } from "../../utils/redis.js";

describe("GET /api/v1/finance/audit-history Authorization", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("returns 401 when unauthenticated via real app router", async () => {
    const { default: app } = await import("../../../app.mjs");
    const res = await request(app).get("/api/v1/finance/audit-history");
    expect(res.status).toBe(401);
  });

  it("denies (403) user with logs.view + finance.view when finance.audit.view is absent", async () => {
    jest.spyOn(redis, "get").mockResolvedValue(JSON.stringify(["logs.view", "finance.view"]));
    jest.spyOn(AuditLogService.prototype, "createAuditLog").mockResolvedValue(null);

    const testApp = express();
    testApp.use((req, _res, next) => {
      req.user = {
        id: "u-logs",
        role: "auditor_logs_only",
        organizationId: "64abc1234567890123456780",
        branchAccess: [{ branchId: "64abc1234567890123456781", isActive: true }],
      };
      next();
    });
    testApp.get("/api/v1/finance/audit-history", authorize("finance.audit.view"), (_req, res) => {
      res.status(200).json({ success: true });
    });
    testApp.use(globalErrorHandler);

    const res = await request(testApp)
      .get("/api/v1/finance/audit-history")
      .set("X-Branch-Id", "64abc1234567890123456781");

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });
});
