import { jest } from "@jest/globals";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { AuthService } from "../../services/auth/auth.service.js";
import { AppError } from "../../utils/errors.js";
import { emailQueue } from "../../queues/client.js";
import { resetPasswordSchema, forgotPasswordSchema } from "../../validation/auth/auth.validation.js";

describe("AuthService - Forgot & Reset Password", () => {
  let authService;
  let mockUserRepo;
  let mockRoleRepo;
  let mockSessionRepo;
  let mockAuditLogService;
  let mockStaffRepo;
  let queueAddSpy;

  beforeEach(() => {
    mockUserRepo = {
      findByEmail: jest.fn(),
      findByResetToken: jest.fn(),
      consumeResetToken: jest.fn(),
      findById: jest.fn(),
    };
    mockRoleRepo = {};
    mockSessionRepo = {
      invalidateAllUserSessions: jest.fn().mockResolvedValue(undefined),
    };
    mockAuditLogService = {
      createAuditLog: jest.fn().mockResolvedValue(undefined),
    };
    mockStaffRepo = {
      findOne: jest.fn().mockResolvedValue({ status: "active" }),
    };
    queueAddSpy = jest
      .spyOn(emailQueue, "add")
      .mockResolvedValue({ id: "job-1" });

    authService = new AuthService(
      mockUserRepo,
      mockRoleRepo,
      mockSessionRepo,
      mockAuditLogService,
      mockStaffRepo
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("forgotPassword", () => {
    it("stores only SHA-256 hash of CSPRNG token, sets ~10m expiry, queues email, and returns generic message without token", async () => {
      const mockUser = {
        _id: "user-1",
        name: "Test User",
        email: "user@example.com",
        organizationId: "org-1",
        passwordResetToken: null,
        passwordResetExpires: null,
        save: jest.fn().mockResolvedValue(true),
      };
      mockUserRepo.findByEmail.mockResolvedValue(mockUser);

      const before = Date.now();
      const result = await authService.forgotPassword("user@example.com");
      const after = Date.now();

      expect(result).toEqual({
        message: "If registered, a password reset link has been sent.",
      });
      expect(queueAddSpy).toHaveBeenCalledTimes(1);
      const [jobName, payload] = queueAddSpy.mock.calls[0];
      expect(jobName).toBe("sendPasswordResetEmail");
      expect(payload.email).toBe("user@example.com");
      expect(payload.token).toMatch(/^[a-f0-9]{64}$/);

      const expectedHash = crypto
        .createHash("sha256")
        .update(payload.token)
        .digest("hex");
      expect(mockUser.passwordResetToken).toBe(expectedHash);
      expect(mockUser.passwordResetToken).not.toBe(payload.token);

      const expiryMs = mockUser.passwordResetExpires.getTime();
      expect(expiryMs).toBeGreaterThanOrEqual(before + 10 * 60 * 1000 - 1000);
      expect(expiryMs).toBeLessThanOrEqual(after + 10 * 60 * 1000 + 1000);
      expect(mockUser.save).toHaveBeenCalledTimes(1);
    });

    it("returns the exact same generic message for unknown email without queueing an email", async () => {
      mockUserRepo.findByEmail.mockResolvedValue(null);

      const result = await authService.forgotPassword("unknown@example.com");

      expect(result).toEqual({
        message: "If registered, a password reset link has been sent.",
      });
      expect(queueAddSpy).not.toHaveBeenCalled();
    });

    it("clears token and returns generic message safely if email queue fails", async () => {
      const mockUser = {
        _id: "user-1",
        name: "Test User",
        email: "user@example.com",
        organizationId: "org-1",
        passwordResetToken: null,
        passwordResetExpires: null,
        save: jest.fn().mockResolvedValue(true),
      };
      mockUserRepo.findByEmail.mockResolvedValue(mockUser);
      queueAddSpy.mockRejectedValueOnce(new Error("Redis unavailable"));

      const result = await authService.forgotPassword("user@example.com");

      expect(result).toEqual({
        message: "If registered, a password reset link has been sent.",
      });
      expect(mockUser.passwordResetToken).toBeNull();
      expect(mockUser.passwordResetExpires).toBeNull();
      expect(mockUser.save).toHaveBeenCalledTimes(2);
    });

    it("validates email input via forgotPasswordSchema", () => {
      expect(
        forgotPasswordSchema.safeParse({ body: { email: "invalid-email" } })
          .success
      ).toBe(false);
      expect(
        forgotPasswordSchema.safeParse({ body: { email: "USER@Example.com" } })
          .data.body.email
      ).toBe("user@example.com");
    });
  });

  describe("resetPassword", () => {
    it("atomically consumes token hash, hashes new password with bcrypt, and invalidates all sessions", async () => {
      const rawToken = crypto.randomBytes(32).toString("hex");
      const expectedHash = crypto
        .createHash("sha256")
        .update(rawToken)
        .digest("hex");

      mockUserRepo.consumeResetToken.mockResolvedValue({
        _id: "user-1",
        organizationId: "org-1",
      });

      const result = await authService.resetPassword(
        rawToken,
        "NewSecurePassword123!"
      );

      expect(result).toEqual({ message: "Password updated successfully" });
      expect(mockUserRepo.consumeResetToken).toHaveBeenCalledTimes(1);

      const [passedHash, passedHashedPassword] =
        mockUserRepo.consumeResetToken.mock.calls[0];
      expect(passedHash).toBe(expectedHash);
      expect(passedHashedPassword).not.toBe("NewSecurePassword123!");
      const isValidHash = await bcrypt.compare(
        "NewSecurePassword123!",
        passedHashedPassword
      );
      expect(isValidHash).toBe(true);
      expect(mockSessionRepo.invalidateAllUserSessions).toHaveBeenCalledWith(
        "user-1",
        null
      );
    });

    it("rejects invalid, expired, or already-used tokens", async () => {
      mockUserRepo.consumeResetToken.mockResolvedValue(null);

      await expect(
        authService.resetPassword("bad-or-expired-token", "NewSecurePassword123!")
      ).rejects.toThrow(new AppError("Invalid or expired password reset token", 400));

      expect(mockSessionRepo.invalidateAllUserSessions).not.toHaveBeenCalled();
    });

    it("prevents concurrent redemption of the same token", async () => {
      const rawToken = crypto.randomBytes(32).toString("hex");
      let consumed = false;

      mockUserRepo.consumeResetToken.mockImplementation(async () => {
        if (consumed) return null;
        consumed = true;
        return { _id: "user-1", organizationId: "org-1" };
      });

      const results = await Promise.allSettled([
        authService.resetPassword(rawToken, "NewSecurePassword123!"),
        authService.resetPassword(rawToken, "AnotherSecurePass123!"),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason.statusCode).toBe(400);
    });

    it("fails explicitly with 500 if session invalidation fails after password update", async () => {
      mockUserRepo.consumeResetToken.mockResolvedValue({
        _id: "user-1",
        organizationId: "org-1",
      });
      mockSessionRepo.invalidateAllUserSessions.mockRejectedValueOnce(
        new Error("DB write error")
      );

      await expect(
        authService.resetPassword("valid-token", "NewSecurePassword123!")
      ).rejects.toMatchObject({ statusCode: 500 });
    });

    it("enforces password policy in resetPasswordSchema", () => {
      expect(
        resetPasswordSchema.safeParse({
          params: { token: "tok" },
          body: { password: "weak" },
        }).success
      ).toBe(false);
      expect(
        resetPasswordSchema.safeParse({
          params: { token: "tok" },
          body: { password: "NewSecurePassword123!" },
        }).success
      ).toBe(true);
    });
  });
});
