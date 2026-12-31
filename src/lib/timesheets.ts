// Client wrappers around the Timesheets + leave-approval + role-management
// feature.
//
// Reads (rosters, timesheet lists, leave lists) go straight to Firestore —
// governed by firestore.rules — rather than through a Cloud Function. That's
// cheaper (no Cloud Run service per read endpoint) and avoids the per-project
// CPU quota that a large batch of Cloud Functions competes for on deploy.
// Writes still go through Cloud Functions, where identity-derivation and the
// approval-chain logic are easier to get right than in the rules DSL.

import { httpsCallable } from "firebase/functions";
import {
  collection,
  getDocs,
  query,
  where,
  Timestamp,
  type DocumentData,
} from "firebase/firestore";
import { functions, db } from "../firebase";
import { ensureConfigured } from "./errors";
import { setServerNow, todayInZone } from "./serverClock";

/**
 * admin/manager/employee/benchsales are STAFF. consultant is someone we placed
 * at a client, who signs in only to file billable hours — see
 * functions/src/timesheets.ts.
 */
export type Role =
  | "admin"
  | "bdm"
  | "recruiter_manager"
  | "bench_sales_manager"
  | "manager"
  | "recruiter"
  | "benchsales"
  | "employee"
  | "consultant";

export const MANAGER_ROLES: Role[] = ["bdm", "recruiter_manager", "bench_sales_manager", "manager"];

export const LEAD_ROLES: Role[] = ["admin", ...MANAGER_ROLES];

export const NON_MANAGER_STAFF_ROLES: Role[] = ["recruiter", "benchsales", "employee"];

export const STAFF_ROLES: Role[] = [...LEAD_ROLES, ...NON_MANAGER_STAFF_ROLES];

export const ROLES: Role[] = [...STAFF_ROLES, "consultant"];

/** What each role is called in the UI. The stored value stays a bare word. */
export const ROLE_LABELS: Record<Role, string> = {
  admin: "admin",
  bdm: "BDM (Business Development Manager)",
  recruiter_manager: "recruiter manager",
  bench_sales_manager: "bench sales manager",
  manager: "manager",
  recruiter: "recruiter",
  benchsales: "bench sales recruiter",
  employee: "employee",
  consultant: "consultant",
};

/** Staff see the recruiter suite; consultants see only their own portal. */
export function isStaff(role: Role | undefined | null): boolean {
  return !!role && role !== "consultant";
}

export function isManagerRole(role: Role | undefined | null): boolean {
  return !!role && MANAGER_ROLES.includes(role);
}

/** Admins and all manager roles share the same management privileges. */
export function isLeadRole(role: Role | undefined | null): boolean {
  return role === "admin" || isManagerRole(role);
}

/** Which timesheet pickers a given role uses. */
export function timesheetPickersForRole(role: Role | undefined | null): {
  jobs: boolean;
  bench: boolean;
  tickets: boolean;
} {
  if (role === "admin") return { jobs: true, bench: true, tickets: true };
  if (role === "recruiter" || role === "recruiter_manager") {
    return { jobs: true, bench: false, tickets: false };
  }
  if (role === "benchsales" || role === "bench_sales_manager") {
    return { jobs: false, bench: true, tickets: false };
  }
  // BDM, employee, legacy manager, or unknown staff role log against assigned Work Board tickets.
  return { jobs: false, bench: false, tickets: true };
}

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  role: Role;
  /** False once deactivated: no longer tracked, and no longer able to sign in. */
  active: boolean;
  deactivatedAt: number | null;
  createdAt: number | null;
  updatedAt: number | null;
}

function toMillis(v: unknown): number | null {
  return v instanceof Timestamp ? v.toMillis() : null;
}

function rowToProfile(id: string, x: DocumentData): UserProfile {
  return {
    uid: id,
    email: String(x.email ?? ""),
    displayName: String(x.displayName ?? ""),
    role: (x.role as Role) ?? "employee",
    // Absent means active — every profile written before deactivation existed.
    active: x.active !== false,
    deactivatedAt: toMillis(x.deactivatedAt),
    createdAt: toMillis(x.createdAt),
    updatedAt: toMillis(x.updatedAt),
  };
}

export async function ensureUserProfile(): Promise<UserProfile> {
  ensureConfigured();
  const callable = httpsCallable<
    { action: string },
    { ok: boolean; profile: UserProfile; serverNow?: number; today?: string }
  >(functions, "userOps");
  const res = await callable({ action: "ensureProfile" });
  // Sync the app's clock to the server's while we're here — every timesheet
  // date is decided by it, and the local clock can be wrong or set wrongly.
  if (res.data.serverNow) setServerNow(res.data.serverNow);
  return res.data.profile;
}

/** Today's timesheet date, on the server's clock rather than the browser's. */
export function timesheetToday(): string {
  return todayInZone(TIMESHEET_ZONE);
}

/** Full roster — admins use it for role management, managers for the team dashboard. */
export async function listUsers(): Promise<UserProfile[]> {
  ensureConfigured();
  const snap = await getDocs(collection(db, "userProfiles"));
  return snap.docs
    .map((d) => rowToProfile(d.id, d.data()))
    .sort((a, b) => (a.displayName || a.email).localeCompare(b.displayName || b.email));
}

export async function setUserRole(uid: string, role: Role): Promise<UserProfile> {
  ensureConfigured();
  const callable = httpsCallable<{ action: string; uid: string; role: Role }, { ok: boolean; user: UserProfile }>(
    functions,
    "userOps"
  );
  const res = await callable({ action: "setRole", uid, role });
  return res.data.user;
}

/**
 * Stop or resume tracking someone. Deactivating deletes nothing: their
 * timesheets, leave and history stay visible exactly as they are.
 */
export async function setUserActive(uid: string, active: boolean): Promise<UserProfile> {
  ensureConfigured();
  const callable = httpsCallable<{ action: string; uid: string; active: boolean }, { ok: boolean; user: UserProfile }>(
    functions,
    "userOps"
  );
  const res = await callable({ action: "setActive", uid, active });
  return res.data.user;
}

/** Hours booked against one requirement on a given day. */
export interface JobHours {
  jobCode: string;
  jobTitle: string;
  client: string;
  hours: number;
}

/**
 * Hours booked against one bench submission. `subKey` identifies the
 * submission row; the rest is a snapshot so the entry still reads months later
 * even if that row leaves the report.
 */
export interface BenchHours {
  subKey: string;
  consultant: string;
  vendor: string;
  jobTitle: string;
  submittedOn: string;
  hours: number;
}

export interface TicketHours {
  issueId: string;
  key: string;
  title: string;
  hours: number;
}

export interface TimesheetEntry {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  date: string; // YYYY-MM-DD
  /** Total for the day — the sum of `jobs`, `bench`, and `tickets` when any are booked. */
  hours: number;
  /** Per-requirement split. Empty on older entries. */
  jobs: JobHours[];
  /** Per-bench-submission split, for bench sales. Empty for everyone else. */
  bench: BenchHours[];
  /** Per-Work-Board-ticket split, for BDM and regular users. Empty for everyone else. */
  tickets: TicketHours[];
  workedOn: string;
  /** Set when a manager/admin filled this day for the person, not the person themselves. */
  filledByUid: string | null;
  filledByName: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

function rowToEntry(id: string, x: DocumentData): TimesheetEntry {
  return {
    id,
    uid: String(x.uid ?? ""),
    email: String(x.email ?? ""),
    displayName: String(x.displayName ?? ""),
    date: String(x.date ?? ""),
    hours: Number(x.hours) || 0,
    jobs: Array.isArray(x.jobs)
      ? (x.jobs as DocumentData[]).map((j) => ({
          jobCode: String(j?.jobCode ?? ""),
          jobTitle: String(j?.jobTitle ?? ""),
          client: String(j?.client ?? ""),
          hours: Number(j?.hours) || 0,
        }))
      : [],
    bench: Array.isArray(x.bench)
      ? (x.bench as DocumentData[]).map((b) => ({
          subKey: String(b?.subKey ?? ""),
          consultant: String(b?.consultant ?? ""),
          vendor: String(b?.vendor ?? ""),
          jobTitle: String(b?.jobTitle ?? ""),
          submittedOn: String(b?.submittedOn ?? ""),
          hours: Number(b?.hours) || 0,
        }))
      : [],
    tickets: Array.isArray(x.tickets)
      ? (x.tickets as DocumentData[]).map((t) => ({
          issueId: String(t?.issueId ?? ""),
          key: String(t?.key ?? ""),
          title: String(t?.title ?? ""),
          hours: Number(t?.hours) || 0,
        }))
      : [],
    workedOn: String(x.workedOn ?? ""),
    filledByUid: x.filledByUid ? String(x.filledByUid) : null,
    filledByName: x.filledByName ? String(x.filledByName) : null,
    createdAt: toMillis(x.createdAt),
    updatedAt: toMillis(x.updatedAt),
  };
}

/**
 * Save a timesheet day.
 *
 * Without `forUid` this is you filling your own, and the server only accepts
 * today's date — so yesterday can never be edited or backdated. With `forUid`
 * (admin/manager only) it fills a day for someone else who missed it, and the
 * entry records who really typed it.
 */
export async function saveTimesheetEntry(
  date: string,
  hours: number,
  workedOn: string,
  jobs: JobHours[] = [],
  forUid?: string,
  bench: BenchHours[] = [],
  tickets: TicketHours[] = []
): Promise<TimesheetEntry> {
  ensureConfigured();
  const callable = httpsCallable<
    {
      action: string;
      date: string;
      hours: number;
      workedOn: string;
      jobs: JobHours[];
      bench: BenchHours[];
      tickets: TicketHours[];
      forUid?: string;
    },
    { ok: boolean; entry: TimesheetEntry }
  >(functions, "timesheetOps");
  const res = await callable({
    action: "saveEntry",
    date,
    hours,
    workedOn,
    jobs,
    bench,
    tickets,
    ...(forUid ? { forUid } : {}),
  });
  return res.data.entry;
}

/**
 * The team's working day, so the client agrees with the server on "today".
 * Must stay identical to TIMESHEET_ZONE in functions/src/timesheets.ts — if the
 * two drift, the form offers a date the server then refuses.
 */
export const TIMESHEET_ZONE = "America/New_York";
/** Shown next to the date so a recruiter knows which midnight closes their day. */
export const TIMESHEET_ZONE_LABEL = "US Eastern";

export async function listMyTimesheets(uid: string, from: string, to: string): Promise<TimesheetEntry[]> {
  ensureConfigured();
  const snap = await getDocs(query(collection(db, "timesheetEntries"), where("uid", "==", uid)));
  let entries = snap.docs.map((d) => rowToEntry(d.id, d.data()));
  if (from) entries = entries.filter((e) => e.date >= from);
  if (to) entries = entries.filter((e) => e.date <= to);
  entries.sort((a, b) => b.date.localeCompare(a.date));
  return entries;
}

// Manager/admin only — enforced by firestore.rules (myRole() check), not by
// this query. Unfiltered on purpose: everyone's entries in range.
export async function listTeamTimesheets(
  from: string,
  to: string
): Promise<{ entries: TimesheetEntry[]; users: UserProfile[] }> {
  ensureConfigured();
  const constraints = [];
  if (from) constraints.push(where("date", ">=", from));
  if (to) constraints.push(where("date", "<=", to));
  const [entriesSnap, usersSnap] = await Promise.all([
    getDocs(query(collection(db, "timesheetEntries"), ...constraints)),
    getDocs(collection(db, "userProfiles")),
  ]);
  return {
    entries: entriesSnap.docs.map((d) => rowToEntry(d.id, d.data())),
    users: usersSnap.docs.map((d) => rowToProfile(d.id, d.data())),
  };
}

export type LeaveType = "half" | "full" | "multi";
export type LeaveStatus = "pending" | "approved" | "rejected";

export interface LeaveRequest {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  role: Role;
  leaveType: LeaveType;
  startDate: string;
  endDate: string;
  reason: string;
  status: LeaveStatus;
  requestedAt: number | null;
  decidedByUid: string | null;
  decidedByName: string | null;
  decidedByEmail: string | null;
  decidedAt: number | null;
  decisionNote: string;
}

function rowToLeave(id: string, x: DocumentData): LeaveRequest {
  return {
    id,
    uid: String(x.uid ?? ""),
    email: String(x.email ?? ""),
    displayName: String(x.displayName ?? ""),
    role: (x.role as Role) ?? "employee",
    leaveType: (x.leaveType as LeaveType) ?? "full",
    startDate: String(x.startDate ?? ""),
    endDate: String(x.endDate ?? ""),
    reason: String(x.reason ?? ""),
    status: (x.status as LeaveStatus) ?? "pending",
    requestedAt: toMillis(x.requestedAt),
    decidedByUid: (x.decidedByUid as string) ?? null,
    decidedByName: (x.decidedByName as string) ?? null,
    decidedByEmail: (x.decidedByEmail as string) ?? null,
    decidedAt: toMillis(x.decidedAt),
    decisionNote: String(x.decisionNote ?? ""),
  };
}

export async function requestLeave(
  leaveType: LeaveType,
  startDate: string,
  endDate: string,
  reason: string
): Promise<LeaveRequest> {
  ensureConfigured();
  const callable = httpsCallable<
    { action: string; leaveType: LeaveType; startDate: string; endDate: string; reason: string },
    { ok: boolean; leave: LeaveRequest }
  >(functions, "timesheetOps");
  const res = await callable({ action: "requestLeave", leaveType, startDate, endDate, reason });
  return res.data.leave;
}

export async function listMyLeaves(uid: string): Promise<LeaveRequest[]> {
  ensureConfigured();
  const snap = await getDocs(query(collection(db, "leaveRequests"), where("uid", "==", uid)));
  return snap.docs
    .map((d) => rowToLeave(d.id, d.data()))
    .sort((a, b) => (b.requestedAt ?? 0) - (a.requestedAt ?? 0));
}

// Admin sees every request; a manager's query is constrained to the roles a
// manager may decide for
// to match firestore.rules (a manager can't list manager/admin leave at all).
export async function listLeaveRequests(role: Role): Promise<LeaveRequest[]> {
  ensureConfigured();
  const base = collection(db, "leaveRequests");
  // A manager sees what a manager may decide. That is both employee-level
  // roles, not just "employee" — a bench sales recruiter whose leave never
  // reached their manager could never have it approved, and their approved
  // days would be missing from the Team Dashboard's day list too.
  const q = isManagerRole(role)
    ? query(base, where("role", "in", NON_MANAGER_STAFF_ROLES))
    : query(base);
  const snap = await getDocs(q);
  return snap.docs
    .map((d) => rowToLeave(d.id, d.data()))
    .sort((a, b) => (b.requestedAt ?? 0) - (a.requestedAt ?? 0));
}

export async function decideLeaveRequest(
  id: string,
  decision: "approved" | "rejected",
  note: string
): Promise<LeaveRequest> {
  ensureConfigured();
  const callable = httpsCallable<
    { action: string; id: string; decision: "approved" | "rejected"; note: string },
    { ok: boolean; leave: LeaveRequest }
  >(functions, "timesheetOps");
  const res = await callable({ action: "decideLeave", id, decision, note });
  return res.data.leave;
}
