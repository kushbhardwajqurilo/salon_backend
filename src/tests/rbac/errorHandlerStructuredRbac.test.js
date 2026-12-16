import { jest } from "@jest/globals";
import { AppError, globalErrorHandler } from "../../utils/errors.js";

const mockRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe("globalErrorHandler structured RBAC error responses", () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it("preserves 422 MISSING_REQUIRED_PERMISSIONS code and details.missingDependencies", () => {
    process.env.NODE_ENV = "production";
    const err = new AppError("One or more selected permissions require prerequisite permissions.", 422);
    err.code = "MISSING_REQUIRED_PERMISSIONS";
    err.details = {
      missingDependencies: [
        {
          parentKey: "finance.create",
          anyOf: ["finance.view", "finance.cash_register.view"],
          type: "conditional",
          reason: "Cash-register create operations require either finance.view or finance.cash_register.view.",
        },
      ],
    };
    const res = mockRes();

    globalErrorHandler(err, { method: "PUT", originalUrl: "/api/v1/rbac/roles/1/permissions" }, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      status: "fail",
      message: "One or more selected permissions require prerequisite permissions.",
      code: "MISSING_REQUIRED_PERMISSIONS",
      details: err.details,
    });
  });

  it("preserves 503 CACHE_INVALIDATION_FAILED code and details.databaseUpdated", () => {
    process.env.NODE_ENV = "production";
    const err = new AppError("Permissions saved, but authorization cache invalidation failed.", 503);
    err.code = "CACHE_INVALIDATION_FAILED";
    err.details = { cacheKey: "rbac:org:o1:role:manager:permissions", databaseUpdated: true };
    const res = mockRes();

    globalErrorHandler(err, { method: "PUT", originalUrl: "/api/v1/rbac/roles/1/permissions" }, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      status: "error",
      message: "Permissions saved, but authorization cache invalidation failed.",
      code: "CACHE_INVALIDATION_FAILED",
      details: { cacheKey: "rbac:org:o1:role:manager:permissions", databaseUpdated: true },
    });
  });

  it("does not leak internal details or stack traces for unknown non-operational errors", () => {
    process.env.NODE_ENV = "production";
    const err = new Error("Internal database password mismatch");
    err.code = "ECONNRESET";
    err.details = { secret: "should-not-leak" };
    const res = mockRes();

    globalErrorHandler(err, { method: "GET", originalUrl: "/api/v1/rbac/roles" }, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      status: "error",
      message: "Something went very wrong!",
    });
  });

  it("preserves existing AppError compatibility without code or details", () => {
    process.env.NODE_ENV = "production";
    const err = new AppError("Role not found", 404);
    const res = mockRes();

    globalErrorHandler(err, { method: "GET", originalUrl: "/api/v1/rbac/roles/1" }, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      status: "fail",
      message: "Role not found",
    });
  });
});
