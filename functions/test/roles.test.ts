import { describe, it, expect } from "vitest";
import {
  isRole,
  isStaff,
  isManagerRole,
  isLeadRole,
  STAFF_ROLES,
  MANAGER_ROLES,
  ROLES,
  roleForNewAccount,
  cleanBench,
  cleanTickets,
  splitTotal,
} from "../src/timesheets.js";

describe("roles", () => {
  it("counts all staff roles as staff and excludes consultant", () => {
    for (const r of ["admin", "bdm", "recruiter", "recruiter_manager", "benchsales", "bench_sales_manager", "manager", "employee"] as const) {
      expect(isStaff(r)).toBe(true);
      expect(STAFF_ROLES).toContain(r);
    }
    expect(isStaff("consultant")).toBe(false);
  });

  it("grants lead privileges to admin and all manager roles", () => {
    for (const r of MANAGER_ROLES) {
      expect(isManagerRole(r)).toBe(true);
      expect(isLeadRole(r)).toBe(true);
    }
    expect(isManagerRole("bdm")).toBe(true);
    expect(isManagerRole("recruiter_manager")).toBe(true);
    expect(isManagerRole("bench_sales_manager")).toBe(true);
    expect(isLeadRole("admin")).toBe(true);
    expect(isLeadRole("recruiter")).toBe(false);
    expect(isLeadRole("benchsales")).toBe(false);
    expect(isLeadRole("employee")).toBe(false);
  });

  it("recognises every role it offers, and nothing else", () => {
    for (const r of ROLES) expect(isRole(r)).toBe(true);
    expect(isRole("bench sales")).toBe(false);
    expect(isRole("superuser")).toBe(false);
    expect(isRole(undefined)).toBe(false);
  });

  it("still starts a staff address as employee, not bench sales", () => {
    // The new role is assigned by an admin, never guessed from an email.
    expect(roleForNewAccount("someone@cliff-services.com")).toBe("employee");
    expect(roleForNewAccount("someone@gmail.com")).toBe("consultant");
  });
});

describe("cleanBench", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    subKey: "anil challa|ramy infotech|vj -2|2026-09-21",
    consultant: "Anil Challa",
    vendor: "Ramy Infotech",
    jobTitle: "VJ -2",
    submittedOn: "2026-09-21",
    hours: 4,
    ...over,
  });

  it("keeps a well-formed row", () => {
    expect(cleanBench([row()])).toEqual([row()]);
  });

  it("drops a row with no key — it identifies no submission", () => {
    expect(cleanBench([row({ subKey: "  " })])).toEqual([]);
  });

  it("merges a repeated submission rather than storing it twice", () => {
    const out = cleanBench([row({ hours: 2 }), row({ hours: 3 })]);
    expect(out).toHaveLength(1);
    expect(out[0].hours).toBe(5);
  });

  it("refuses hours outside a day, naming the consultant", () => {
    expect(() => cleanBench([row({ hours: 0 })])).toThrow(/Anil Challa/);
    expect(() => cleanBench([row({ hours: 25 })])).toThrow(/between 0 and 24/);
    expect(() => cleanBench([row({ hours: "abc" })])).toThrow();
  });

  it("is empty for anything that isn't a list", () => {
    expect(cleanBench(undefined)).toEqual([]);
    expect(cleanBench("nope")).toEqual([]);
  });
});

describe("cleanTickets", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    issueId: "abc123",
    key: "CLF-12",
    title: "Follow up with client",
    hours: 3,
    ...over,
  });

  it("keeps a well-formed ticket row and merges duplicates", () => {
    expect(cleanTickets([row()])).toEqual([row()]);
    const merged = cleanTickets([row({ hours: 2 }), row({ hours: 1.5 })]);
    expect(merged).toHaveLength(1);
    expect(merged[0].hours).toBe(3.5);
  });

  it("drops blank keys and rejects invalid hours", () => {
    expect(cleanTickets([row({ key: "  " })])).toEqual([]);
    expect(() => cleanTickets([row({ hours: 0 })])).toThrow(/CLF-12/);
    expect(() => cleanTickets([row({ hours: 25 })])).toThrow(/between 0 and 24/);
  });
});

describe("splitTotal", () => {
  const job = (hours: number) => ({ jobCode: "CS-1", jobTitle: "", client: "", hours });
  const sub = (hours: number) => ({
    subKey: `k${hours}`, consultant: "A", vendor: "", jobTitle: "", submittedOn: "", hours,
  });
  const ticket = (hours: number) => ({
    issueId: `i${hours}`, key: `CLF-${hours}`, title: "Task", hours,
  });

  it("adds requirements, bench submissions, and Work Board tickets together", () => {
    expect(splitTotal([job(4)], [sub(2)], [ticket(3)])).toBe(9);
  });

  it("works when only one bucket is filled", () => {
    expect(splitTotal([job(8)], [])).toBe(8);
    expect(splitTotal([], [sub(8)])).toBe(8);
    expect(splitTotal([], [], [ticket(6)])).toBe(6);
    expect(splitTotal([], [], [])).toBe(0);
  });
});
