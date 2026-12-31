import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getCandidatePool, matchCandidatesToJd, keywordMatchRoles, PoolCandidate } from "../lib/candidatePool";
import { getLlmUsageSummary } from "../lib/resume";
import { getUseAI } from "../lib/preferences";
import { friendlyError } from "../lib/errors";
import LlmUsagePanel from "../components/LlmUsagePanel";
import Pagination, { usePagination } from "../components/Pagination";
import MultiSelectFilter, { FilterOption } from "../components/MultiSelectFilter";
import TopCandidates, { type TopPrefill } from "./TopCandidates";
import { useInactiveUserMatcher } from "../lib/staffDirectory";

const dateOnly = (s: string) => (s ? s.split(/\s+/)[0] : "—");

// ---- Filter helpers -------------------------------------------------------

const BLANK = "__blank__";
const BLANK_LABEL = "— Not set";

/** "Irving,Texas", "irving ,  texas" and "Irving, Texas" are the same place. */
const normLocation = (s: string) => s.trim().replace(/\s*,\s*/g, ", ").replace(/\s+/g, " ");
const keyOf = (s: string) => (s.trim() ? s.trim().toLowerCase() : BLANK);
const digits = (s: string) => s.replace(/\D/g, "");

/** Ceipal dates arrive as "MM/DD/YYYY ..." — fall back to whatever Date can read. Returns local-midnight ms. */
function parseDay(s: string): number | null {
  const t = (s || "").trim();
  if (!t) return null;
  const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return new Date(+m[3], +m[1] - 1, +m[2]).getTime();
  const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return new Date(+iso[1], +iso[2] - 1, +iso[3]).getTime();
  const d = Date.parse(t);
  return Number.isNaN(d) ? null : new Date(new Date(d).toDateString()).getTime();
}
const fromInput = (v: string) => (v ? parseDay(v) : null);
const toInputDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Splits "java, python; aws" into separate terms, dropping blanks and duplicates (case-insensitive). */
function mergeTerms(existing: string[], raw: string): string[] {
  const out = [...existing];
  const seen = new Set(existing.map((t) => t.toLowerCase()));
  for (const part of raw.split(/[,;\n\t]+/)) {
    const t = part.trim().slice(0, 60);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out.slice(0, 20);
}

/** Distinct values of one field, with counts, sorted by most common. */
function facet(rows: PoolCandidate[], pick: (c: PoolCandidate) => string[], labelOf: (raw: string) => string = (x) => x): FilterOption[] {
  const m = new Map<string, { label: string; count: number }>();
  for (const c of rows) {
    for (const raw of new Set(pick(c).map((v) => v ?? ""))) {
      const k = keyOf(raw);
      const cur = m.get(k);
      if (cur) cur.count++;
      else m.set(k, { label: k === BLANK ? BLANK_LABEL : labelOf(raw.trim()), count: 1 });
    }
  }
  return [...m.entries()]
    .map(([value, v]) => ({ value, label: v.label, count: v.count }))
    .sort((a, b) => (a.value === BLANK ? 1 : b.value === BLANK ? -1 : b.count - a.count || a.label.localeCompare(b.label)));
}

type Filters = {
  search: string; // the text still being typed — applied live as one more term
  terms: string[]; // committed search terms, shown as chips in the box
  termMode: "any" | "all"; // a candidate must match any one term, or every term
  locations: string[];
  roles: string[];
  clients: string[];
  statuses: string[];
  recruiters: string[];
  from: string; // yyyy-mm-dd
  to: string;
  minSubs: string;
};
const EMPTY: Filters = { search: "", terms: [], termMode: "any", locations: [], roles: [], clients: [], statuses: [], recruiters: [], from: "", to: "", minSubs: "" };
const STORE_KEY = "candidatePool.filters";

function loadFilters(): Filters {
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    if (!raw) return EMPTY;
    const saved = { ...EMPTY, ...JSON.parse(raw) } as Filters;
    // Older saves had no terms/termMode; anything malformed falls back to empty.
    return {
      ...saved,
      terms: Array.isArray(saved.terms) ? saved.terms.filter((t) => typeof t === "string") : [],
      termMode: saved.termMode === "all" ? "all" : "any",
    };
  } catch {
    return EMPTY;
  }
}

// ---------------------------------------------------------------------------

export default function CandidatePool() {
  const qc = useQueryClient();
  // Refresh means "go past the cache to Ceipal". It rides a ref rather than the
  // query key so a refresh reuses the same cache entry, and the table keeps
  // showing the rows it has while the live pull runs.
  const forceLive = useRef(false);
  const poolQ = useQuery({
    queryKey: ["candidatePool"],
    queryFn: () => {
      const live = forceLive.current;
      forceLive.current = false;
      return getCandidatePool(live);
    },
  });
  const pool = poolQ.data;
  const usageQ = useQuery({ queryKey: ["llmUsageSummary"], queryFn: () => getLlmUsageSummary() });
  const candidates = pool?.candidates ?? [];

  const [jd, setJd] = useState("");
  const [matching, setMatching] = useState(false);
  const [matchInfo, setMatchInfo] = useState<string | null>(null);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [matchRoles, setMatchRoles] = useState<Set<string> | null>(null); // null = show all

  // Filters survive moving to another page and back within the session.
  const [f, setF] = useState<Filters>(loadFilters);

  // Tabs: the full pool, or the team's hand-picked Top candidates.
  const [tab, setTab] = useState<"all" | "top">(() => {
    try { return sessionStorage.getItem("candidatePool.tab") === "top" ? "top" : "all"; } catch { return "all"; }
  });
  useEffect(() => {
    try { sessionStorage.setItem("candidatePool.tab", tab); } catch { /* storage off — fine */ }
  }, [tab]);
  const [topCount, setTopCount] = useState<number | null>(null);
  const [topPrefill, setTopPrefill] = useState<TopPrefill>(null);
  const clearTopPrefill = useCallback(() => setTopPrefill(null), []);
  const starCandidate = (c: PoolCandidate) => {
    setTopPrefill({ name: c.name, role: c.latestRole, email: c.email, phone: c.mobile, submittedBy: c.latestRecruiter });
    setTab("top");
  };
  const setFilter = <K extends keyof Filters>(k: K, v: Filters[K]) => setF((cur) => ({ ...cur, [k]: v }));
  useEffect(() => {
    try { sessionStorage.setItem(STORE_KEY, JSON.stringify(f)); } catch { /* storage off — fine */ }
  }, [f]);

  const distinctRoles = useMemo(
    () => Array.from(new Set(candidates.flatMap((c) => c.roles).filter(Boolean))),
    [candidates]
  );

  // Step 1: the JD match (unchanged behaviour).
  const jdMatched = useMemo<PoolCandidate[]>(() => {
    if (!matchRoles) return candidates;
    return candidates.filter((c) => c.roles.some((r) => matchRoles.has(r)));
  }, [candidates, matchRoles]);

  const isInactive = useInactiveUserMatcher();

  // Dropdown options come from the JD-matched set, so they never offer a value
  // that can only produce an empty table.
  const options = useMemo(
    () => ({
      locations: facet(jdMatched, (c) => [normLocation(c.location || "")]),
      roles: facet(jdMatched, (c) => (c.roles.length ? c.roles : [c.latestRole || ""])),
      clients: facet(jdMatched, (c) => [c.latestClient || ""]),
      statuses: facet(jdMatched, (c) => [c.status || ""]),
      recruiters: facet(jdMatched, (c) => [c.latestRecruiter || ""]).filter(
        (o) => o.value === BLANK || !isInactive(o.label)
      ),
    }),
    [jdMatched, isInactive]
  );

  // Step 2: the filter bar.
  const filtered = useMemo<PoolCandidate[]>(() => {
    const terms = [...f.terms, f.search.trim()].map((t) => t.toLowerCase()).filter(Boolean);
    const locs = new Set(f.locations);
    const roles = new Set(f.roles);
    const clients = new Set(f.clients);
    const statuses = new Set(f.statuses);
    const recs = new Set(f.recruiters);
    const from = fromInput(f.from);
    const to = fromInput(f.to);
    const minSubs = f.minSubs ? Number(f.minSubs) : 0;

    return jdMatched.filter((c) => {
      if (terms.length) {
        const text = `${c.name} ${c.email} ${c.latestRole} ${c.roles.join(" ")} ${c.location} ${c.latestClient} ${c.status} ${c.latestRecruiter}`.toLowerCase();
        const phone = digits(c.mobile || "");
        const hit = (t: string) => {
          if (text.includes(t)) return true;
          const td = digits(t);
          return td.length >= 3 && td.length === t.replace(/[\s()+.-]/g, "").length && phone.includes(td);
        };
        const ok = f.termMode === "all" ? terms.every(hit) : terms.some(hit);
        if (!ok) return false;
      }
      if (locs.size && !locs.has(keyOf(normLocation(c.location || "")))) return false;
      if (roles.size) {
        const rs = c.roles.length ? c.roles : [c.latestRole || ""];
        if (!rs.some((r) => roles.has(keyOf(r)))) return false;
      }
      if (clients.size && !clients.has(keyOf(c.latestClient || ""))) return false;
      if (statuses.size && !statuses.has(keyOf(c.status || ""))) return false;
      if (recs.size && !recs.has(keyOf(c.latestRecruiter || ""))) return false;
      if (from != null || to != null) {
        const d = parseDay(c.latestSubmittedOn);
        if (d == null) return false;
        if (from != null && d < from) return false;
        if (to != null && d > to) return false;
      }
      if (minSubs > 0 && (c.count ?? 0) < minSubs) return false;
      return true;
    });
  }, [jdMatched, f]);

  const { page, setPage, pageCount, pageItems, pageSize, setPageSize, total, startIndex } = usePagination(filtered, 25, "candidatePool");

  // Back to page 1 when the filters change — but not on first load, so a page
  // remembered by usePagination survives navigating away and back.
  const filterSig = JSON.stringify(f);
  const lastSig = useRef(filterSig);
  useEffect(() => {
    if (lastSig.current === filterSig) return;
    lastSig.current = filterSig;
    setPage(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterSig]);

  const filterCount =
    (f.search.trim() || f.terms.length ? 1 : 0) +
    [f.locations, f.roles, f.clients, f.statuses, f.recruiters].filter((a) => a.length > 0).length +
    (f.from || f.to ? 1 : 0) +
    (f.minSubs ? 1 : 0);

  const quickRange = (days: number) => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    setF((cur) => ({ ...cur, from: toInputDate(d), to: "" }));
  };
  const quickActive = (days: number) => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return f.from === toInputDate(d) && !f.to;
  };

  // Removable chips for whatever is currently applied.
  const chips: { label: string; clear: () => void }[] = [];
  const labelFor = (opts: FilterOption[], v: string) => opts.find((o) => o.value === v)?.label ?? v;
  const listChip = (name: string, key: "locations" | "roles" | "clients" | "statuses" | "recruiters", opts: FilterOption[]) => {
    const vals = f[key];
    if (!vals.length) return;
    const text = vals.length <= 2 ? vals.map((v) => labelFor(opts, v)).join(", ") : `${vals.length} selected`;
    chips.push({ label: `${name}: ${text}`, clear: () => setFilter(key, []) });
  };
  {
    const all = [...f.terms, ...(f.search.trim() ? [f.search.trim()] : [])];
    if (all.length) {
      const joiner = f.termMode === "all" ? " AND " : " OR ";
      chips.push({
        label: `Search: ${all.map((t) => `"${t}"`).join(joiner)}`,
        clear: () => setF((c) => ({ ...c, terms: [], search: "" })),
      });
    }
  }

  // ---- search box handlers ----
  const commitDraft = () => {
    if (!f.search.trim()) return;
    setF((c) => ({ ...c, terms: mergeTerms(c.terms, c.search), search: "" }));
  };
  const onSearchChange = (v: string) => {
    // Typing or pasting a comma turns everything before it into chips.
    const cut = Math.max(v.lastIndexOf(","), v.lastIndexOf(";"));
    if (cut >= 0) {
      setF((c) => ({ ...c, terms: mergeTerms(c.terms, v.slice(0, cut)), search: v.slice(cut + 1).trimStart() }));
    } else {
      setFilter("search", v);
    }
  };
  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitDraft();
    } else if (e.key === "Backspace" && !f.search && f.terms.length) {
      setFilter("terms", f.terms.slice(0, -1));
    }
  };
  const removeTerm = (t: string) => setFilter("terms", f.terms.filter((x) => x !== t));
  const termTotal = f.terms.length + (f.search.trim() ? 1 : 0);
  const searchRef = useRef<HTMLInputElement>(null);
  listChip("Location", "locations", options.locations);
  listChip("Role", "roles", options.roles);
  listChip("Client", "clients", options.clients);
  listChip("Status", "statuses", options.statuses);
  listChip("Recruiter", "recruiters", options.recruiters);
  if (f.from || f.to) chips.push({ label: `Submitted: ${f.from || "any"} → ${f.to || "today"}`, clear: () => setF((c) => ({ ...c, from: "", to: "" })) });
  if (f.minSubs) chips.push({ label: `Subs ≥ ${f.minSubs}`, clear: () => setFilter("minSubs", "") });

  const runMatch = async () => {
    if (jd.trim().length < 15) {
      setMatchError("Paste a job description (a sentence or two) to filter the pool.");
      return;
    }
    setMatchError(null);
    setMatching(true);
    try {
      const useAI = getUseAI();
      let relevant: string[];
      if (useAI) {
        try {
          relevant = await matchCandidatesToJd(jd, distinctRoles);
          qc.invalidateQueries({ queryKey: ["llmUsageSummary"] });
          setMatchInfo(`AI matched ${relevant.length} of ${distinctRoles.length} roles to this JD.`);
        } catch (e) {
          // AI failed — fall back to keyword matching.
          relevant = keywordMatchRoles(jd, distinctRoles);
          setMatchInfo(`AI unavailable (${friendlyError(e)}) — used keyword matching: ${relevant.length} roles.`);
        }
      } else {
        relevant = keywordMatchRoles(jd, distinctRoles);
        setMatchInfo(`Keyword match (AI off): ${relevant.length} of ${distinctRoles.length} roles.`);
      }
      setMatchRoles(new Set(relevant));
      setPage(0);
    } catch (e) {
      setMatchError(friendlyError(e));
    } finally {
      setMatching(false);
    }
  };

  const clearMatch = () => {
    setMatchRoles(null);
    setMatchInfo(null);
    setMatchError(null);
    setJd("");
  };

  const countText = (() => {
    const base = matchRoles ? `${jdMatched.length} JD matches` : `${candidates.length} candidates`;
    return filterCount > 0 || matchRoles
      ? `Showing ${filtered.length} of ${base}${matchRoles ? ` (pool: ${candidates.length})` : ""}.`
      : `${candidates.length} candidates in the pool.`;
  })();

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", flexWrap: "wrap", gap: "0.5rem" }}>
        <div>
          <h1>Candidate Pool</h1>
          <p className="muted" style={{ marginTop: "-0.25rem" }}>
            Candidates already sourced and submitted (vetted). Paste a job description to surface the
            ones whose past role matches — reach out to them before sourcing fresh.
          </p>
        </div>
        <button
          className="btn secondary"
          onClick={() => { forceLive.current = true; poolQ.refetch(); }}
          disabled={poolQ.isFetching}
        >
          {poolQ.isFetching ? <span className="spinner dark" /> : "⟳"} Refresh
        </button>
      </div>

      {/* JD match */}
      <div className="card">
        <div className="field" style={{ margin: 0 }}>
          <label>Match by job description</label>
          <textarea
            value={jd}
            onChange={(e) => setJd(e.target.value)}
            placeholder="Paste the job description here… (e.g. a Backend Developer JD will surface people submitted to Java Developer roles)"
            style={{ minHeight: 90 }}
          />
        </div>
        <div style={{ display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap", marginTop: "0.6rem" }}>
          <button className="btn" onClick={runMatch} disabled={matching || candidates.length === 0}>
            {matching ? <span className="spinner" /> : "🔎"} Find matching candidates
          </button>
          {matchRoles && (
            <button className="btn ghost" onClick={clearMatch}>Clear — show all</button>
          )}
          <span className="muted" style={{ fontSize: "0.82rem" }}>
            {getUseAI() ? "AI matching on" : "Keyword matching (AI off in Preferences)"}
          </span>
        </div>
        {matchError && <div className="alert error" style={{ marginTop: "0.6rem" }}>{matchError}</div>}
        {matchInfo && !matchError && <p className="muted" style={{ margin: "0.5rem 0 0", fontSize: "0.85rem" }}>{matchInfo}</p>}
      </div>

      {/* Tabs — above the filters */}
      <div className="cp-tabs" role="tablist" aria-label="Candidate lists">
        <button type="button" role="tab" aria-selected={tab === "all"} className={`cp-tab${tab === "all" ? " on" : ""}`} onClick={() => setTab("all")}>
          👥 All candidates <span className="cp-tab-count">{candidates.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === "top"} className={`cp-tab${tab === "top" ? " on" : ""}`} onClick={() => setTab("top")}>
          ⭐ Top candidates {topCount != null && <span className="cp-tab-count">{topCount}</span>}
        </button>
      </div>

      {/* Mounted even when hidden, so the tab count stays live and switching back is instant. */}
      <div hidden={tab !== "top"}>
        <TopCandidates prefill={topPrefill} onPrefillUsed={clearTopPrefill} onCountChange={setTopCount} />
      </div>

      <div hidden={tab !== "all"}>
      {/* Filters */}
      <div className="card">
        <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap", alignItems: "center" }}>
          <div
            onClick={() => searchRef.current?.focus()}
            style={{
              flex: "1 1 320px",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "0.3rem",
              minHeight: 38,
              padding: "0.25rem 0.5rem",
              border: "1px solid var(--line)",
              borderRadius: 8,
              background: "var(--card-raised)",
              cursor: "text",
            }}
          >
            <span aria-hidden style={{ opacity: 0.6, marginRight: 2 }}>🔍</span>
            {f.terms.map((t) => (
              <span
                key={t}
                className="pill"
                style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "var(--brand-light)", color: "var(--brand)", fontWeight: 600 }}
              >
                {t}
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); removeTerm(t); }}
                  aria-label={`Remove ${t}`}
                  style={{ border: "none", background: "transparent", color: "inherit", cursor: "pointer", padding: 0, fontSize: "0.95rem", lineHeight: 1 }}
                >
                  ×
                </button>
              </span>
            ))}
            <input
              ref={searchRef}
              value={f.search}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={onSearchKey}
              onBlur={commitDraft}
              placeholder={f.terms.length ? "Add another term…" : "Search name, email, phone, role, location… — press Enter or comma to add more"}
              aria-label="Search terms"
              style={{ flex: "1 1 160px", minWidth: 120, border: "none", outline: "none", background: "transparent", color: "var(--ink)", font: "inherit", padding: "0.25rem 0" }}
            />
          </div>
          {termTotal >= 2 && (
            <div role="group" aria-label="How search terms combine" style={{ display: "inline-flex", border: "1px solid var(--line)", borderRadius: 8, overflow: "hidden" }}>
              {(["any", "all"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setFilter("termMode", m)}
                  title={m === "any" ? "Show candidates matching at least one term" : "Show candidates matching every term"}
                  style={{
                    border: "none",
                    padding: "0.4rem 0.7rem",
                    font: "inherit",
                    fontSize: "0.82rem",
                    cursor: "pointer",
                    background: f.termMode === m ? "var(--brand)" : "transparent",
                    color: f.termMode === m ? "#fff" : "var(--muted)",
                    fontWeight: f.termMode === m ? 700 : 500,
                  }}
                >
                  {m === "any" ? "Match any" : "Match all"}
                </button>
              ))}
            </div>
          )}
          <MultiSelectFilter label="Location" options={options.locations} selected={f.locations} onChange={(v) => setFilter("locations", v)} />
          <MultiSelectFilter label="Role" options={options.roles} selected={f.roles} onChange={(v) => setFilter("roles", v)} />
          <MultiSelectFilter label="Client" options={options.clients} selected={f.clients} onChange={(v) => setFilter("clients", v)} />
          <MultiSelectFilter label="Status" options={options.statuses} selected={f.statuses} onChange={(v) => setFilter("statuses", v)} />
          <MultiSelectFilter label="Recruiter" options={options.recruiters} selected={f.recruiters} onChange={(v) => setFilter("recruiters", v)} />
        </div>

        <div style={{ display: "flex", gap: "0.9rem", flexWrap: "wrap", alignItems: "flex-end", marginTop: "0.75rem" }}>
          <div className="field" style={{ margin: 0 }}>
            <label>Last submitted from</label>
            <input type="date" value={f.from} max={f.to || undefined} onChange={(e) => setFilter("from", e.target.value)} />
          </div>
          <div className="field" style={{ margin: 0 }}>
            <label>to</label>
            <input type="date" value={f.to} min={f.from || undefined} onChange={(e) => setFilter("to", e.target.value)} />
          </div>
          <div style={{ display: "flex", gap: "0.35rem", paddingBottom: 2 }}>
            {[7, 30, 90].map((d) => (
              <button
                key={d}
                type="button"
                className="btn ghost"
                style={{
                  padding: "0.35rem 0.6rem",
                  fontSize: "0.82rem",
                  ...(quickActive(d) ? { background: "var(--brand-light)", color: "var(--brand)", borderColor: "var(--brand)" } : {}),
                }}
                onClick={() => quickRange(d)}
              >
                Last {d}d
              </button>
            ))}
          </div>
          <div className="field" style={{ margin: 0, width: 130 }}>
            <label>Min. submissions</label>
            <select value={f.minSubs} onChange={(e) => setFilter("minSubs", e.target.value)}>
              <option value="">Any</option>
              {[2, 3, 5, 10].map((n) => <option key={n} value={n}>{n}+</option>)}
            </select>
          </div>
          <div style={{ flex: 1 }} />
          {filterCount > 0 && (
            <button className="btn ghost" style={{ padding: "0.4rem 0.75rem" }} onClick={() => setF(EMPTY)}>
              Clear all filters ({filterCount})
            </button>
          )}
        </div>

        {chips.length > 0 && (
          <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap", marginTop: "0.75rem" }}>
            {chips.map((c) => (
              <span key={c.label} className="pill" style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "var(--brand-light)", color: "var(--brand)" }}>
                {c.label}
                <button
                  type="button"
                  onClick={c.clear}
                  aria-label={`Remove ${c.label}`}
                  style={{ border: "none", background: "transparent", color: "inherit", cursor: "pointer", padding: 0, fontSize: "0.95rem", lineHeight: 1 }}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        {poolQ.isLoading ? (
          <div className="center-load" style={{ minHeight: "30vh" }}><div className="spinner dark" /></div>
        ) : poolQ.error ? (
          <div className="alert error">
            <strong>Couldn&#39;t load the candidate pool.</strong>
            <p style={{ margin: "0.4rem 0 0" }}>{friendlyError(poolQ.error)}</p>
          </div>
        ) : (
          <>
            {pool?.stale && (
              <div className="alert error" style={{ marginBottom: "0.6rem" }}>
                <strong>Ceipal didn&#39;t answer — showing the last good pull{pool.fetchedAt ? ` from ${new Date(pool.fetchedAt).toLocaleString()}` : ""}.</strong>
                {pool.problem && <p style={{ margin: "0.4rem 0 0" }}>{pool.problem}</p>}
              </div>
            )}
            <p className="sub">{countText}</p>
            <div className="table-wrap" style={{ maxHeight: "62vh" }}>
              <table className="data">
                <thead>
                  <tr>
                    <th style={{ width: 40 }}>#</th>
                    <th>Candidate</th>
                    <th>Email</th>
                    <th>Mobile</th>
                    <th>Location</th>
                    <th>Latest role</th>
                    <th>Client</th>
                    <th>Status</th>
                    <th style={{ textAlign: "right" }}>Subs</th>
                    <th>Last submitted</th>
                    <th style={{ width: 40 }} aria-label="Add to Top candidates" />
                  </tr>
                </thead>
                <tbody>
                  {pageItems.map((c, i) => (
                    <tr key={(c.email || c.mobile || c.name) + i}>
                      <td className="muted">{startIndex + i + 1}</td>
                      <td style={{ whiteSpace: "normal", fontWeight: 600 }}>{c.name || "—"}</td>
                      <td style={{ whiteSpace: "normal" }}>{c.email || "—"}</td>
                      <td style={{ whiteSpace: "nowrap" }}>{c.mobile || "—"}</td>
                      <td style={{ whiteSpace: "normal" }}>{c.location || "—"}</td>
                      <td style={{ whiteSpace: "normal" }} title={c.roles.join(" · ")}>{c.latestRole || "—"}</td>
                      <td style={{ whiteSpace: "normal" }}>{c.latestClient || "—"}</td>
                      <td style={{ whiteSpace: "normal" }}>{c.status || "—"}</td>
                      <td style={{ textAlign: "right" }}>{c.count}</td>
                      <td style={{ whiteSpace: "nowrap" }}>{dateOnly(c.latestSubmittedOn)}</td>
                      <td>
                        <button type="button" className="cp-star" title="Add to Top candidates" aria-label={`Add ${c.name} to Top candidates`} onClick={() => starCandidate(c)}>
                          ☆
                        </button>
                      </td>
                    </tr>
                  ))}
                  {filtered.length === 0 && (
                    <tr>
                      <td colSpan={11} style={{ textAlign: "center", padding: "1.5rem", color: "var(--muted)" }}>
                        {filterCount > 0 ? (
                          <>
                            No candidates match these filters.{" "}
                            <button className="btn ghost" style={{ padding: "0.2rem 0.6rem", marginLeft: 6 }} onClick={() => setF(EMPTY)}>
                              Clear filters
                            </button>
                          </>
                        ) : matchRoles ? "No candidates match this job description." : "No candidates in the pool."}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <Pagination page={page} pageCount={pageCount} total={total} pageSize={pageSize} onPage={setPage} onPageSize={setPageSize} />
          </>
        )}
      </div>
      </div>

      <LlmUsagePanel summary={usageQ.data} />
    </div>
  );
}