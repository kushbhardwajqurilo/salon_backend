import { PERMISSION_ALIASES } from "../config/permissions.js";
import { AppError } from "./errors.js";

export const canDelegateRole = (callerPermissions, targetPermissions) => {
  if (!Array.isArray(callerPermissions) || callerPermissions.length === 0) {
    return false;
  }
  if (!Array.isArray(targetPermissions)) {
    return false;
  }

  const callerPermissionSet = new Set(callerPermissions);
  return targetPermissions.every((permission) => {
    const permissionName =
      typeof permission === "string" ? permission : permission?.name;
    if (!permissionName) return false;

    const aliases = PERMISSION_ALIASES[permissionName] || [permissionName];
    return aliases.some((alias) => callerPermissionSet.has(alias));
  });
};

export const assertCanDelegateRole = (caller, targetRole) => {
  if (!canDelegateRole(caller?.permissions, targetRole?.permissions || [])) {
    throw new AppError(
      "Access denied. You cannot assign a role with permissions you do not possess.",
      403,
    );
  }
};
