// Staff directory — the list of people a Work Board issue can be assigned to.
//
// Why a separate collection: `userProfiles` can only be listed by admins and
// managers (see firestore.rules), and it holds more than a recruiter should see.
// This collection holds just { email, name } and every member of staff can read it.
//
// How it fills up:
//   1. Every staff member writes their OWN entry each time they open the portal.
//   2. When an admin or manager opens the portal (or presses "Refresh employee
//      list" on the Work Board), every active staff profile is copied in and
//      deactivated people are removed, so the list is complete even for people
//      who have not signed in since this shipped.

import { useEffect, useMemo, useState } from "react";
import {
  collection,
  doc,
  getDocs,
  onSnapshot,
  serverTimestamp,
  setDoc,
  writeBatch,
} from "firebase/firestore";
import { db } from "../firebase";
import { useAuth } from "../context/AuthContext";

export interface StaffMember {
  uid: string;
  email: string; // lower-cased
  name: string;
  active: boolean;
}

const STAFF_ROLES = ["admin", "manager", "employee", "benchsales"];
const DIR = collection(db, "staffDirectory");

const nameFromEmail = (email: string) =>
  email
    .split("@")[0]
    .split(/[._-]+/)
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join(" ");

const normName = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

// userProfiles was written before this existed, so look for a name under the
// usual field names and fall back to one derived from the email address.
/**
 * A usable person's name, or "" when the value is blank or is really an email.
 *
 * Accounts made with email + password have no display name, and the server
 * stores the email in its place — so "a name" is often an address, which made
 * the assignee list read "ravi@cliff-services.com — ravi@cliff-services.com".
 */
function realName(v: unknown): string {
  const t = typeof v === "string" ? v.trim() : "";
  return t && !t.includes("@") ? t.slice(0, 120) : "";
}

function pickName(d: Record<string, unknown>, email: string): string {
  for (const k of ["displayName", "name", "fullName"]) {
    const n = realName(d[k]);
    if (n) return n;
  }
  return nameFromEmail(email);
}

/**
 * Build a fast predicate that returns true when a display name or email belongs
 * to a deactivated account. Active accounts with the same display name win so
 * a name collision never hides an active user.
 */
export function buildInactiveMatcher(
  entries: { email?: string; name?: string; displayName?: string; active?: boolean }[]
): (nameOrEmail: string) => boolean {
  const activeNames = new Set<string>();
  const inactiveEmails = new Set<string>();
  const inactiveNames = new Set<string>();

  for (const e of entries) {
    if (e.active === false) continue;
    const email = (e.email ?? "").trim().toLowerCase();
    for (const raw of [e.name, e.displayName, email ? nameFromEmail(email) : ""]) {
      const n = realName(raw);
      if (n) activeNames.add(normName(n));
    }
  }

  for (const e of entries) {
    if (e.active !== false) continue;
    const email = (e.email ?? "").trim().toLowerCase();
    if (email) inactiveEmails.add(email);
    for (const raw of [e.name, e.displayName, email ? nameFromEmail(email) : ""]) {
      const n = realName(raw);
      if (n) {
        const key = normName(n);
        if (!activeNames.has(key)) inactiveNames.add(key);
      }
    }
  }

  if (inactiveEmails.size === 0 && inactiveNames.size === 0) {
    return () => false;
  }

  return (nameOrEmail: string) => {
    const raw = (nameOrEmail ?? "").trim();
    if (!raw) return false;
    const low = raw.toLowerCase();
    if (inactiveEmails.has(low)) return true;
    return inactiveNames.has(normName(raw));
  };
}

function docToStaffMember(id: string, x: Record<string, unknown>): StaffMember {
  const email = typeof x.email === "string" ? x.email.trim().toLowerCase() : "";
  // realName also repairs entries already saved with an email as the name.
  return {
    uid: id,
    email,
    name: realName(x.name) || (email ? nameFromEmail(email) : ""),
    active: x.active !== false,
  };
}

/** Live directory of ALL entries (active and inactive), sorted by name. */
export function subscribeAllDirectory(
  onData: (staff: StaffMember[]) => void,
  onError: (e: Error) => void
): () => void {
  return onSnapshot(
    DIR,
    (snap) =>
      onData(
        snap.docs
          .map((d) => docToStaffMember(d.id, d.data()))
          .filter((s) => s.email || s.name)
          .sort((a, b) => a.name.localeCompare(b.name))
      ),
    onError
  );
}

/** Live directory of ACTIVE staff only, sorted by name. */
export function subscribeDirectory(onData: (staff: StaffMember[]) => void, onError: (e: Error) => void): () => void {
  return subscribeAllDirectory(
    (all) => onData(all.filter((s) => s.active && s.email)),
    onError
  );
}

/**
 * React hook returning a live predicate `isInactive(nameOrEmail)` backed by
 * `staffDirectory`. Works for all staff roles and updates immediately when an
 * account is deactivated or reactivated.
 */
export function useInactiveUserMatcher(): (nameOrEmail: string) => boolean {
  const [entries, setEntries] = useState<StaffMember[]>([]);
  useEffect(() => subscribeAllDirectory(setEntries, () => setEntries([])), []);
  return useMemo(() => buildInactiveMatcher(entries), [entries]);
}

async function registerSelf(uid: string, email: string, name: string) {
  await setDoc(doc(DIR, uid), {
    email: email.toLowerCase(),
    name: name.slice(0, 120),
    active: true,
    updatedAt: serverTimestamp(),
  });
}

export interface SyncReport {
  added: number;
  updated: number;
  removed: number;
  total: number; // staff now in the directory from profiles
  skipped: { who: string; reason: string }[];
}

/**
 * Admin/manager only: mirror active staff profiles into the directory and mark
 * deactivated ones inactive so dropdowns everywhere filter them out.
 */
export async function syncFromProfiles(): Promise<SyncReport> {
  const [profiles, current] = await Promise.all([getDocs(collection(db, "userProfiles")), getDocs(DIR)]);
  const existing = new Map(current.docs.map((d) => [d.id, d.data()]));
  const report: SyncReport = { added: 0, updated: 0, removed: 0, total: 0, skipped: [] };
  const ops: ((b: ReturnType<typeof writeBatch>) => void)[] = [];

  for (const p of profiles.docs) {
    const d = p.data();
    const email = typeof d.email === "string" ? d.email.trim().toLowerCase() : "";
    const role = typeof d.role === "string" ? d.role : "";
    const who = email || pickName(d, "") || `profile ${p.id}`;
    const have = existing.get(p.id);
    const drop = () => {
      if (have) { ops.push((b) => b.delete(doc(DIR, p.id))); report.removed++; }
    };

    if (role === "consultant") { drop(); continue; } // consultants are not staff; not worth listing
    if (!STAFF_ROLES.includes(role)) {
      report.skipped.push({ who, reason: role ? `role is "${role}" — needs admin, manager, employee or benchsales` : "no role assigned yet" });
      drop();
      continue;
    }
    if (d.active === false) {
      report.skipped.push({ who, reason: "deactivated" });
      const name = pickName(d, email);
      if (email || name) {
        if (have && have.active !== false) report.removed++;
        if (!have || have.active !== false || have.email !== email || have.name !== name) {
          ops.push((b) =>
            b.set(doc(DIR, p.id), { email, name, active: false, updatedAt: serverTimestamp() })
          );
        }
      } else {
        drop();
      }
      continue;
    }
    if (!email) { report.skipped.push({ who, reason: "profile has no email saved — they will be added when they next open the portal" }); continue; }

    report.total++;
    const name = pickName(d, email);
    if (!have) {
      ops.push((b) => b.set(doc(DIR, p.id), { email, name, active: true, updatedAt: serverTimestamp() }));
      report.added++;
    } else if (have.email !== email || have.name !== name || have.active === false) {
      ops.push((b) => b.set(doc(DIR, p.id), { email, name, active: true, updatedAt: serverTimestamp() }));
      report.updated++;
    }
  }

  // Firestore batches cap at 500 writes, so commit in chunks.
  for (let i = 0; i < ops.length; i += 400) {
    const batch = writeBatch(db);
    ops.slice(i, i + 400).forEach((op) => op(batch));
    await batch.commit();
  }
  return report;
}

/**
 * Call once from Layout. Keeps the signed-in person's own entry current and,
 * for admins/managers, the whole list. Failures are swallowed: the directory is
 * a convenience, and the app must work the same without it.
 */
export function useStaffDirectorySync() {
  const { user, profile } = useAuth();
  const role = (profile as unknown as { role?: string } | null)?.role;
  const uid = user?.uid;
  const email = user?.email;

  useEffect(() => {
    if (!uid || !email || !role || !STAFF_ROLES.includes(role)) return;
    const profileData = (profile ?? {}) as unknown as Record<string, unknown>;
    const name = realName(user?.displayName) || pickName(profileData, email);
    registerSelf(uid, email, name).catch((e) => console.warn("staffDirectory: could not register self", e));
    if (role === "admin" || role === "manager") {
      syncFromProfiles().catch((e) => console.warn("staffDirectory: sync from profiles failed", e));
    }
    // Once per sign-in, not on every profile object change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, email, role]);
}