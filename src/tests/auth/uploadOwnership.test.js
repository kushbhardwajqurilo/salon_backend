import { jest, describe, it, expect, beforeEach } from "@jest/globals";

const mockDeleteFromCloudinary = jest.fn();
const mockFindOne = jest.fn();

jest.unstable_mockModule("../../services/cloudinary.service.js", () => ({
  cloudinary: { utils: { api_sign_request: jest.fn(() => "sig") } },
  deleteFromCloudinary: mockDeleteFromCloudinary,
}));

jest.unstable_mockModule("../../models/audit/auditLog.model.js", () => ({
  AUDIT_ACTIONS: {
    MEDIA_UPLOAD_SIGNED: "MEDIA_UPLOAD_SIGNED",
    MEDIA_UPLOAD_CLEANED: "MEDIA_UPLOAD_CLEANED",
  },
  AuditLog: {
    findOne: mockFindOne,
  },
}));

jest.unstable_mockModule("../../services/audit/auditLog.service.js", () => ({
  AuditLogService: class {
    async createAuditLog() {
      return {};
    }
  },
}));

const { cleanupUpload } = await import("../../controllers/upload.controller.js");

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

describe("Upload cleanupUpload organization ownership", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("allows same-organization deletion when ownership record exists", async () => {
    mockFindOne.mockResolvedValue({ _id: "log-1", organizationId: "org-1" });
    const req = {
      user: { _id: "u1", organizationId: "org-1" },
      body: { publicId: "employees/avatars/org_org-1/123_abc" },
    };
    const res = makeRes();

    await cleanupUpload(req, res);

    expect(mockFindOne).toHaveBeenCalledWith({
      action: "MEDIA_UPLOAD_SIGNED",
      entityType: "MediaUpload",
      entityId: "employees/avatars/org_org-1/123_abc",
      organizationId: "org-1",
    });
    expect(mockDeleteFromCloudinary).toHaveBeenCalledWith("employees/avatars/org_org-1/123_abc");
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("denies cross-organization deletion and does not call Cloudinary", async () => {
    mockFindOne.mockResolvedValue(null);
    const req = {
      user: { _id: "u2", organizationId: "org-2" },
      body: { publicId: "employees/avatars/org_org-1/123_abc" },
    };
    const res = makeRes();

    await cleanupUpload(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockDeleteFromCloudinary).not.toHaveBeenCalled();
  });

  it("denies unknown asset or manipulated URL without calling Cloudinary", async () => {
    mockFindOne.mockResolvedValue(null);
    const req = {
      user: { _id: "u1", organizationId: "org-1" },
      body: { url: "https://res.cloudinary.com/demo/image/upload/foreign_asset.jpg" },
    };
    const res = makeRes();

    await cleanupUpload(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockDeleteFromCloudinary).not.toHaveBeenCalled();
  });

  it("denies missing organizationId or missing target", async () => {
    const res1 = makeRes();
    await cleanupUpload({ user: {}, body: { publicId: "x" } }, res1);
    expect(res1.status).toHaveBeenCalledWith(401);

    const res2 = makeRes();
    await cleanupUpload({ user: { organizationId: "org-1" }, body: {} }, res2);
    expect(res2.status).toHaveBeenCalledWith(400);
    expect(mockDeleteFromCloudinary).not.toHaveBeenCalled();
  });

  it("returns 500 and never reports success when Cloudinary deletion fails", async () => {
    mockFindOne.mockResolvedValue({ _id: "log-1", organizationId: "org-1" });
    mockDeleteFromCloudinary.mockRejectedValue(new Error("Cloudinary timeout"));
    const req = {
      user: { _id: "u1", organizationId: "org-1" },
      body: { publicId: "employees/avatars/org_org-1/123_abc" },
    };
    const res = makeRes();

    await cleanupUpload(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: "Internal error purging asset.",
    });
  });
});
