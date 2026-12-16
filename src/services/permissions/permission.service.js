import { PermissionRepository } from "../../repositories/permissions/permission.repository.js";
import {
  resolvePermissionDependencies,
  isCanonicalPermission,
} from "../../config/permissions.js";
import {
  resolvePermissionRelationships,
  getFullRelationshipCatalog,
} from "../../config/permissionRelationships.js";
import { AppError } from "../../utils/errors.js";
import { redis } from "../../utils/redis.js";

export class PermissionService {
  constructor() {
    this.permissionRepo = new PermissionRepository();
  }

  async createPermission(data, userId = null) {
    const existing = await this.permissionRepo.findByName(data.name);
    if (existing) {
      throw new AppError("Permission already exists", 400);
    }
    const created = await this.permissionRepo.create(data, userId);
    try {
      await redis.del("rbac:modules");
    } catch (err) {
      // Ignore cache invalidation error
    }
    return created;
  }

  async listPermissions(options, context = {}) {
    const result = await this.permissionRepo.listPermissions(options);
    const enrichedData = (result.data || []).map((item) => {
      const plain = typeof item.toObject === "function" ? item.toObject() : { ...item };
      const permKey = plain.name || plain.key;
      return {
        ...plain,
        isCanonical: isCanonicalPermission(permKey),
        dependencies: resolvePermissionDependencies(permKey, context),
        relationships: resolvePermissionRelationships(permKey, context),
      };
    });
    return {
      ...result,
      data: enrichedData,
    };
  }

  async getRelationshipCatalog(context = {}) {
    return getFullRelationshipCatalog(context);
  }

  async listModules() {
    const cacheKey = "rbac:modules";
    try {
      const cached = await redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (err) {
      // Fallback to database query if Redis fails
    }

    const modules = await this.permissionRepo.getDistinctModules();

    try {
      await redis.setex(cacheKey, 86400, JSON.stringify(modules));
    } catch (err) {
      // Ignore cache write error
    }

    return modules;
  }
}
