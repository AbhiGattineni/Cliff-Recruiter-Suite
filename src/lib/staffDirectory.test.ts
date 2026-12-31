import { describe, it, expect } from "vitest";
import { buildInactiveMatcher } from "./staffDirectory";

describe("buildInactiveMatcher", () => {
  it("returns false for everything when no accounts are inactive", () => {
    const isInactive = buildInactiveMatcher([
      { email: "alice@cliff-services.com", name: "Alice Smith", active: true },
      { email: "bob@cliff-services.com", name: "Bob Jones" },
    ]);
    expect(isInactive("Alice Smith")).toBe(false);
    expect(isInactive("alice@cliff-services.com")).toBe(false);
    expect(isInactive("Bob Jones")).toBe(false);
    expect(isInactive("")).toBe(false);
  });

  it("matches inactive accounts by email, display name, or email-derived name (case & whitespace insensitive)", () => {
    const isInactive = buildInactiveMatcher([
      { email: "alice@cliff-services.com", name: "Alice Smith", active: true },
      { email: "john.doe@cliff-services.com", name: "John Doe", active: false },
      { email: "jane_roe@cliff-services.com", name: "", active: false },
    ]);

    expect(isInactive("john.doe@cliff-services.com")).toBe(true);
    expect(isInactive("JOHN.DOE@CLIFF-SERVICES.COM")).toBe(true);
    expect(isInactive("John Doe")).toBe(true);
    expect(isInactive("  john   doe  ")).toBe(true);
    // Derived from email local-part when display name is blank
    expect(isInactive("Jane Roe")).toBe(true);
    expect(isInactive("jane_roe@cliff-services.com")).toBe(true);

    // Active and unknown people are not matched
    expect(isInactive("Alice Smith")).toBe(false);
    expect(isInactive("alice@cliff-services.com")).toBe(false);
    expect(isInactive("Charlie External")).toBe(false);
  });

  it("does not hide an active user by name when an inactive user shares the same display name", () => {
    const isInactive = buildInactiveMatcher([
      { email: "ravi.new@cliff-services.com", name: "Ravi Kumar", active: true },
      { email: "ravi.old@cliff-services.com", name: "Ravi Kumar", active: false },
    ]);

    // Email of the deactivated account still matches
    expect(isInactive("ravi.old@cliff-services.com")).toBe(true);
    // Email of the active account does not match
    expect(isInactive("ravi.new@cliff-services.com")).toBe(false);
    // Shared display name does not match so the active person isn't hidden
    expect(isInactive("Ravi Kumar")).toBe(false);
  });
});
