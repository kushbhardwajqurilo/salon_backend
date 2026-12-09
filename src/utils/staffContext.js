import mongoose from "mongoose";

export const STAFF_LIST_CONTEXTS = {
  ALL: "all",
  APPOINTMENT_CALENDAR: "appointment_calendar",
  APPOINTMENT_BOOKING: "appointment_booking",
  SERVICE_EXECUTION: "service_execution",
  SALES_ATTRIBUTION: "sales_attribution",
};

export const SERVICE_PROVIDER_CONTEXTS = new Set([
  STAFF_LIST_CONTEXTS.APPOINTMENT_CALENDAR,
  STAFF_LIST_CONTEXTS.APPOINTMENT_BOOKING,
  STAFF_LIST_CONTEXTS.SERVICE_EXECUTION,
]);

export const NON_SERVICE_ROLE_NAMES = new Set([
  "owner",
  "manager",
  "receptionist",
  "cashier",
  "admin",
  "administrator",
  "accountant",
  "superadmin",
]);

const NON_SERVICE_DESIGNATION_REGEX =
  /\b(manager|mgr|owner|founder|ceo|cfo|coo|admin|administrator|receptionist|front[\s-]?desk|cashier|billing|accountant|accounts|hr|human\s+resources|coordinator|telecaller|housekeeping|cleaner|janitor|security|guard|peon|helper|superadmin)\b/i;

const SERVICE_PROVIDER_DESIGNATION_REGEX =
  /\b(stylist|hairdresser|hair|colorist|colourist|barber|beautician|esthetician|aesthetician|therapist|makeup|make[\s-]?up|mua|pmu|nail|waxing|spa|facial|massage|laser|mehndi|mehendi|bridal|grooming|creative\s+director|apprentice|trainee|intern|technician|artist|specialist)\b/i;

/**
 * Returns true if the requested UI/API context should only list stylists / service providers.
 */
export function isServiceProviderContext(context) {
  return Boolean(context && SERVICE_PROVIDER_CONTEXTS.has(String(context)));
}

/**
 * Determines whether a staff member is eligible to perform salon services and appear in
 * appointment booking / calendar / service-execution contexts.
 *
 * Resolution priority:
 * 1. Explicit `isServiceProvider` boolean on the Staff record (supports working managers, etc.)
 * 2. Explicit non-service designation keywords (manager, receptionist, cashier, admin, etc.)
 * 3. Explicit service-provider designation keywords (stylist, beautician, colorist, therapist, etc.)
 * 4. Linked User RBAC role fallback (owner, manager, receptionist, cashier, etc.)
 * 5. Safe backward-compatible default (`true`) when neither designation nor role indicates non-service.
 */
export function resolveStaffIsServiceProvider(staff, linkedUserRoleName = null) {
  if (!staff) return false;

  if (typeof staff.isServiceProvider === "boolean") {
    return staff.isServiceProvider;
  }

  const designation = String(staff.designation || "").trim();
  const roleName = String(
    linkedUserRoleName ||
      staff.userRoleName ||
      staff.roleName ||
      staff.userId?.role?.name ||
      "",
  )
    .trim()
    .toLowerCase();

  if (designation && NON_SERVICE_DESIGNATION_REGEX.test(designation)) {
    return false;
  }

  if (designation && SERVICE_PROVIDER_DESIGNATION_REGEX.test(designation)) {
    return true;
  }

  if (roleName && NON_SERVICE_ROLE_NAMES.has(roleName)) {
    return false;
  }

  return true;
}

/**
 * Safely loads linked User role names for staff records whose `isServiceProvider` is not explicitly set.
 * Handles disconnected/mocked Mongoose environments gracefully.
 */
export async function loadStaffUserRoleMap(staffList, UserModel, session = null) {
  const roleMap = new Map();
  if (!Array.isArray(staffList) || staffList.length === 0 || !UserModel) {
    return roleMap;
  }

  const userIdsToFetch = [];
  const staffIdsByUserId = new Map();

  for (const staff of staffList) {
    if (!staff || typeof staff.isServiceProvider === "boolean") continue;
    const rawUser = staff.userId;
    if (!rawUser) continue;

    // Handle already-populated userId.role
    if (typeof rawUser === "object" && rawUser.role?.name) {
      roleMap.set(String(staff._id || staff.id), String(rawUser.role.name).toLowerCase());
      continue;
    }

    const uid =
      typeof rawUser === "object" && rawUser._id
        ? String(rawUser._id)
        : String(rawUser);

    if (!uid) continue;
    userIdsToFetch.push(uid);
    const list = staffIdsByUserId.get(uid) || [];
    list.push(String(staff._id || staff.id));
    staffIdsByUserId.set(uid, list);
  }

  if (userIdsToFetch.length === 0) {
    return roleMap;
  }

  const isMocked =
    typeof UserModel.find?.mock !== "undefined" ||
    Boolean(UserModel.find?._isMockFunction);
  if (mongoose.connection.readyState === 0 && !isMocked) {
    return roleMap;
  }

  try {
    let query = UserModel.find({ _id: { $in: [...new Set(userIdsToFetch)] } });
    if (session && typeof query?.session === "function") {
      query = query.session(session);
    }
    if (typeof query?.select === "function") {
      query = query.select("role");
    }
    if (typeof query?.populate === "function") {
      query = query.populate("role", "name");
    }
    const users =
      typeof query?.lean === "function" ? await query.lean() : await query;

    for (const user of users || []) {
      const uid = String(user._id);
      const roleName = user.role?.name ? String(user.role.name).toLowerCase() : null;
      if (!roleName) continue;
      for (const sid of staffIdsByUserId.get(uid) || []) {
        roleMap.set(sid, roleName);
      }
    }
  } catch {
    // Non-fatal fallback: designation classification still applies
  }

  return roleMap;
}

/**
 * Filters a list of staff documents according to the requested operational context.
 */
export function filterStaffByContext(staffList, context, userRoleMap = new Map()) {
  if (!Array.isArray(staffList)) return [];
  if (!isServiceProviderContext(context)) return staffList;

  return staffList.filter((staff) => {
    const sid = String(staff._id || staff.id || "");
    const linkedRoleName = userRoleMap.get(sid) || null;
    return resolveStaffIsServiceProvider(staff, linkedRoleName);
  });
}
