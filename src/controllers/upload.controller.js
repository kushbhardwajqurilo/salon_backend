import crypto from "crypto";
import {
  cloudinary,
  deleteFromCloudinary,
} from "../services/cloudinary.service.js";
import { env } from "../config/env.js";
import { AuditLogService } from "../services/audit/auditLog.service.js";
import { AUDIT_ACTIONS, AuditLog } from "../models/audit/auditLog.model.js";

const auditLogService = new AuditLogService();

const ALLOWED_FOLDERS = {
  "employees/avatars": {
    tags: ["temp_upload"],
  },
};

/**
 * POST /api/upload/sign
 */
export const generateUploadSignature = async (req, res) => {
  try {
    const { folder = "employees/avatars" } = req.body;

    if (!ALLOWED_FOLDERS[folder]) {
      return res.status(400).json({
        success: false,
        message: `Forbidden destination folder: ${folder}`,
      });
    }

    const orgId = req.user?.organizationId;
    if (!orgId) {
      return res.status(401).json({
        success: false,
        message: "Organization context is required for upload signing.",
      });
    }

    const folderConfig = ALLOWED_FOLDERS[folder];
    const timestamp = Math.round(new Date().getTime() / 1000);
    const uniqueSuffix = crypto.randomBytes(4).toString("hex");
    const publicId = `${folder}/org_${orgId}/${Date.now()}_${uniqueSuffix}`;

    // Cloudinary signing contract: parameters must be signed in alphabetical order
    const paramsToSign = {
      folder,
      public_id: publicId,
      tags: folderConfig.tags.join(","),
      timestamp,
    };

    const apiSecret =
      env.CLOUDINARY_API_SECRET || process.env.CLOUDINARY_API_SECRET;
    const apiKey = env.CLOUDINARY_API_KEY || process.env.CLOUDINARY_API_KEY;
    const cloudName =
      env.CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME;

    const signature = cloudinary.utils.api_sign_request(
      paramsToSign,
      apiSecret,
    );

    await auditLogService
      .createAuditLog(
        {
          action: AUDIT_ACTIONS.MEDIA_UPLOAD_SIGNED,
          entityType: "MediaUpload",
          entityId: publicId,
          branchId: req.branchId || req.user?.branchId || null,
          description: `Generated upload signature for ${folder}`,
          metadata: { folder, publicId },
        },
        req.user?.organizationId || null,
        req.user?._id || req.user?.id || null,
      )
      .catch(() => {});

    return res.status(200).json({
      success: true,
      data: {
        signature,
        timestamp,
        apiKey,
        cloudName,
        folder,
        publicId,
        tags: folderConfig.tags.join(","),
        uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
      },
    });
  } catch (error) {
    console.error(
      "[Upload Controller Error] Failed to generate signature:",
      error,
    );
    return res.status(500).json({
      success: false,
      message: "Internal error generating media upload credentials.",
    });
  }
};

/**
 * POST /api/upload/cleanup
 */
export const cleanupUpload = async (req, res) => {
  try {
    const orgId = req.user?.organizationId;
    if (!orgId) {
      return res.status(401).json({
        success: false,
        message: "Organization context is required for asset cleanup.",
      });
    }

    const { publicId, url } = req.body;
    const rawTarget = publicId || url;

    if (!rawTarget || typeof rawTarget !== "string" || !rawTarget.trim()) {
      return res.status(400).json({
        success: false,
        message: "A publicId or url is required for asset cleanup.",
      });
    }

    const resolvedPublicId = rawTarget.trim();
    const ownershipRecord = await AuditLog.findOne({
      action: AUDIT_ACTIONS.MEDIA_UPLOAD_SIGNED,
      entityType: "MediaUpload",
      entityId: resolvedPublicId,
      organizationId: orgId,
    });

    if (!ownershipRecord) {
      return res.status(403).json({
        success: false,
        message: "Access denied: asset does not belong to your organization.",
      });
    }

    await deleteFromCloudinary(resolvedPublicId);

    await auditLogService
      .createAuditLog(
        {
          action: AUDIT_ACTIONS.MEDIA_UPLOAD_CLEANED,
          entityType: "MediaUpload",
          entityId: resolvedPublicId,
          branchId: req.branchId || req.user?.branchId || null,
          description: `Cleaned up media asset ${resolvedPublicId}`,
          metadata: { publicId, url },
        },
        orgId,
        req.user?._id || req.user?.id || null,
      )
      .catch(() => {});

    return res.status(200).json({
      success: true,
      message: "Media asset purged successfully.",
    });
  } catch (error) {
    console.error(
      "[Upload Controller Error] Failed to run asset cleanup:",
      error,
    );
    return res.status(500).json({
      success: false,
      message: "Internal error purging asset.",
    });
  }
};
