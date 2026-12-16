import { describe, expect, it } from "@jest/globals";
import {
  assertCanDelegateRole,
  canDelegateRole,
} from "../../utils/roleDelegation.js";
import { AppError } from "../../utils/errors.js";

describe("role permission delegation", () => {
  it("allows a target permission set that is a subset of caller permissions", () => {
    expect(
      canDelegateRole(
        ["users.create", "reports.view", "dashboard.view"],
        [{ name: "reports.view" }, { name: "dashboard.view" }],
      ),
    ).toBe(true);
  });

  it("denies delegation when any target permission is missing", () => {
    expect(
      canDelegateRole(
        ["users.create", "reports.view"],
        ["reports.view", "dashboard.view"],
      ),
    ).toBe(false);
  });

  it("denies delegation when the caller's effective permission list is empty", () => {
    expect(canDelegateRole([], [])).toBe(false);
    expect(() => assertCanDelegateRole({ permissions: [] }, { permissions: [] }))
      .toThrow(AppError);
  });

  it("resolves the existing customer permission aliases for delegation", () => {
    expect(
      canDelegateRole(["users.create", "customers.edit"], [
        "customers.update",
      ]),
    ).toBe(true);
  });
});
