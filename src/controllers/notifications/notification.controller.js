import mongoose from "mongoose";
import { asyncHandler, AppError } from "../../utils/errors.js";
import { Notification } from "../../models/notifications/notification.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { Staff } from "../../models/staff/staff.model.js";
import { User } from "../../models/users/user.model.js";
import { NotificationTemplate } from "../../models/notifications/notificationTemplate.model.js";
import { NotificationAutomation } from "../../models/notifications/notificationAutomation.model.js";
import { SENSITIVE_PAYLOAD_KEYS } from "../../services/notifications/notificationEventContract.js";
import {
  resolveAndRenderNotificationTemplate,
  getNotificationCatalog,
} from "../../services/notifications/notificationTemplate.service.js";
import {
  createAutomation,
  setAutomationEnabled,
  updateAutomationSchedule,
  deleteAutomation,
} from "../../services/notifications/notificationAutomation.service.js";

async function resolveRecipientNames(items) {
  const customerIds = []; // customer, payer, beneficiary
  const userIds = [];     // staff, employee, user, admin (all point to User docs)

  for (const n of items) {
    const id = n.recipientId ? String(n.recipientId) : "";
    if (!mongoose.Types.ObjectId.isValid(id)) continue;
    if (
      n.recipientType === "customer" ||
      n.recipientType === "payer" ||
      n.recipientType === "beneficiary"
    ) {
      customerIds.push(id);
    } else if (
      n.recipientType === "staff" ||
      n.recipientType === "employee" ||
      n.recipientType === "user" ||
      n.recipientType === "admin"
    ) {
      // recipientResolver.service.js sets recipientId to the User document's _id
      // for staff/employee/user/admin types, not a Staff document's _id.
      userIds.push(id);
    }
  }

  const [customers, users] = await Promise.all([
    customerIds.length
      ? Customer.find({ _id: { $in: customerIds } }).select("name").lean()
      : [],
    userIds.length
      ? User.find({ _id: { $in: userIds } }).select("name").lean()
      : [],
  ]);

  const nameMap = new Map();
  for (const c of customers) {
    nameMap.set(`customer:${c._id}`, c.name);
    nameMap.set(`payer:${c._id}`, c.name);
    nameMap.set(`beneficiary:${c._id}`, c.name);
  }
  for (const u of users) {
    nameMap.set(`user:${u._id}`, u.name);
    nameMap.set(`staff:${u._id}`, u.name);
    nameMap.set(`employee:${u._id}`, u.name);
    nameMap.set(`admin:${u._id}`, u.name);
  }

  return items.map((n) => ({
    ...n,
    recipientName:
      nameMap.get(`${n.recipientType}:${n.recipientId}`) || null,
  }));
}

export const listNotifications = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  const filter = { organizationId: req.organizationId };

  if (req.branchId) filter.branchId = req.branchId;
  if (req.query.channel) filter.channel = String(req.query.channel);
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.purpose || req.query.event) {
    filter.purpose = String(req.query.purpose || req.query.event);
  }
  if (req.query.search && String(req.query.search).trim()) {
    const escaped = String(req.query.search)
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    filter.$or = [
      { recipient: regex },
      { subject: regex },
      { message: regex },
      { purpose: regex },
    ];
  }

  const [items, total] = await Promise.all([
    Notification.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select("-failureReason")
      .lean(),
    Notification.countDocuments(filter),
  ]);

  const enriched = await resolveRecipientNames(items);
  const sanitized = enriched.map((n) => ({
    ...n,
    metadata: n.purpose === "payroll" ? { portalLinkOnly: true } : n.metadata,
  }));

  res.json({ success: true, data: sanitized, pagination: { page, limit, total } });
});

export const getNotificationById = asyncHandler(async (req, res) => {
  const filter = { _id: req.params.id, organizationId: req.organizationId };
  if (req.branchId) filter.branchId = req.branchId;

  const doc = await Notification.findOne(filter).select("-failureReason").lean();
  if (!doc) throw new AppError("Notification not found", 404);

  const [enriched] = await resolveRecipientNames([doc]);

  res.json({
    success: true,
    data: {
      ...enriched,
      metadata: doc.purpose === "payroll" ? { portalLinkOnly: true } : doc.metadata,
    },
  });
});

export const listTemplates = asyncHandler(async (req, res) => {
  const templates = await NotificationTemplate.find({
    organizationId: { $in: [req.organizationId, null] },
  })
    .sort({ eventType: 1, channel: 1 })
    .lean();

  res.json({ success: true, data: templates });
});

export const getCatalog = asyncHandler(async (req, res) => {
  const catalog = await getNotificationCatalog(req.organizationId);
  res.json({ success: true, data: catalog });
});

export const upsertOrgTemplate = asyncHandler(async (req, res) => {
  const { eventType, channel, purpose, subject = "", body, allowedVariables = [], isActive = true } = req.body;
  if (!eventType || !channel || !purpose || !body) {
    throw new AppError("eventType, channel, purpose, and body are required", 400);
  }

  const hasSensitiveVar = allowedVariables.some((v) =>
    SENSITIVE_PAYLOAD_KEYS.includes(String(v).toLowerCase()),
  );
  if (hasSensitiveVar || (String(eventType).startsWith("payroll.") && allowedVariables.some((v) => v !== "brandName"))) {
    throw new AppError("Sensitive or restricted payroll variables are not permitted", 400);
  }

  const doc = await NotificationTemplate.findOneAndUpdate(
    { organizationId: req.organizationId, eventType, channel },
    {
      $set: {
        purpose,
        subject: String(subject).slice(0, 200),
        body: String(body).slice(0, 4000),
        allowedVariables,
        isActive: Boolean(isActive),
      },
    },
    { upsert: true, returnDocument: 'after', runValidators: true },
  );

  res.json({ success: true, data: doc });
});

export const previewTemplate = asyncHandler(async (req, res) => {
  const { eventType, channel, variables = {} } = req.body;
  if (!eventType || !channel) {
    throw new AppError("eventType and channel are required", 400);
  }
  const rendered = await resolveAndRenderNotificationTemplate({
    organizationId: req.organizationId,
    eventType,
    channel,
    variables,
  });
  res.json({ success: true, data: rendered });
});

export const listAutomations = asyncHandler(async (req, res) => {
  const filter = { organizationId: req.organizationId };
  if (req.branchId) filter.branchId = req.branchId;
  const items = await NotificationAutomation.find(filter).sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: items });
});

export const createAutomationHandler = asyncHandler(async (req, res) => {
  const { name, description, triggerType, eventType, scheduleCron, channel, purpose, branchId, templateId } = req.body;
  const isOrgWide = req.user?.role === "owner" || Boolean(req.user?.hasOrgWideAccess);
  const resolvedBranchId = req.branchId || (isOrgWide ? branchId || null : null);
  if (!isOrgWide && !resolvedBranchId) {
    return res.status(403).json({ success: false, message: "Branch scope is required to create an automation" });
  }
  const doc = await createAutomation(
    { name, description, triggerType, eventType, scheduleCron, channel, purpose, branchId: resolvedBranchId, templateId: templateId || null },
    { organizationId: req.organizationId, userId: req.user?.id || null },
  );
  res.status(201).json({ success: true, data: doc });
});

export const toggleAutomationHandler = asyncHandler(async (req, res) => {
  if (req.branchId) {
    const existing = await NotificationAutomation.findOne({ _id: req.params.id, organizationId: req.organizationId, branchId: req.branchId }).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Automation not found in this branch" });
    }
  }
  const doc = await setAutomationEnabled(req.params.id, Boolean(req.body.isEnabled), {
    organizationId: req.organizationId,
    userId: req.user?.id || null,
  });
  res.json({ success: true, data: doc });
});

export const updateAutomationScheduleHandler = asyncHandler(async (req, res) => {
  if (req.branchId) {
    const existing = await NotificationAutomation.findOne({ _id: req.params.id, organizationId: req.organizationId, branchId: req.branchId }).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Automation not found in this branch" });
    }
  }
  const doc = await updateAutomationSchedule(
    req.params.id,
    { scheduleCron: req.body.scheduleCron },
    { organizationId: req.organizationId, userId: req.user?.id || null },
  );
  res.json({ success: true, data: doc });
});

export const deleteAutomationHandler = asyncHandler(async (req, res) => {
  if (req.branchId) {
    const existing = await NotificationAutomation.findOne({ _id: req.params.id, organizationId: req.organizationId, branchId: req.branchId }).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Automation not found in this branch" });
    }
  }
  const doc = await deleteAutomation(req.params.id, { organizationId: req.organizationId });
  res.json({ success: true, data: doc });
});

export const getMyInbox = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const recipientId = req.user?.id || req.user?._id;
  if (!recipientId) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(30, Math.max(1, Number(req.query.limit) || 10));
  const baseFilter = { organizationId, recipientId };
  const queryFilter = { ...baseFilter };

  if (req.query.cursor) {
    try {
      const decoded = JSON.parse(
        Buffer.from(String(req.query.cursor), "base64url").toString("utf8"),
      );
      const cursorDate = new Date(decoded.createdAt);
      const cursorId = decoded._id;
      if (Number.isNaN(cursorDate.getTime()) || !cursorId) {
        return res.status(400).json({ success: false, message: "Invalid cursor" });
      }
      queryFilter.$or = [
        { createdAt: { $lt: cursorDate } },
        { createdAt: cursorDate, _id: { $lt: cursorId } },
      ];
    } catch {
      return res.status(400).json({ success: false, message: "Invalid cursor" });
    }
  }

  const query = Notification.find(queryFilter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1);
  if (!req.query.cursor && page > 1) {
    query.skip((page - 1) * limit);
  }

  const [rawItems, total, unreadCount] = await Promise.all([
    query.lean(),
    Notification.countDocuments(baseFilter),
    Notification.countDocuments({ ...baseFilter, readAt: null }),
  ]);

  const hasMore = rawItems.length > limit;
  const items = hasMore ? rawItems.slice(0, limit) : rawItems;
  const lastItem = items[items.length - 1];
  const nextCursor =
    hasMore && lastItem
      ? Buffer.from(
          JSON.stringify({ createdAt: lastItem.createdAt, _id: lastItem._id }),
          "utf8",
        ).toString("base64url")
      : null;

  const safeItems = items.map((item) => ({
    _id: item._id,
    notificationId: item.notificationId,
    eventType: item.eventType,
    purpose: item.purpose,
    channel: item.channel,
    branchId: item.branchId || null,
    createdAt: item.createdAt,
    readAt: item.readAt || null,
    isRead: Boolean(item.readAt),
    metadata: item.purpose === "payroll" ? { portalLinkOnly: true } : item.metadata || {},
  }));

  res.json({
    success: true,
    data: safeItems,
    unreadCount,
    pagination: { page, limit, total, hasMore, nextCursor },
  });
});

export const markInboxItemRead = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const recipientId = req.user?.id || req.user?._id;
  if (!recipientId) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }

  const existing = await Notification.findOne({
    _id: req.params.id,
    organizationId,
    recipientId,
  });
  if (!existing) {
    return res.status(404).json({ success: false, message: "Notification not found" });
  }

  if (!existing.readAt) {
    existing.readAt = new Date();
    await existing.save();
  }

  res.json({
    success: true,
    data: {
      _id: existing._id,
      readAt: existing.readAt,
      isRead: true,
    },
  });
});

export const markAllInboxRead = asyncHandler(async (req, res) => {
  const organizationId = req.organizationId;
  const recipientId = req.user?.id || req.user?._id;
  if (!recipientId) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }

  const result = await Notification.updateMany(
    { organizationId, recipientId, readAt: null },
    { $set: { readAt: new Date() } },
  );

  res.json({
    success: true,
    modifiedCount: result.modifiedCount ?? 0,
  });
});
