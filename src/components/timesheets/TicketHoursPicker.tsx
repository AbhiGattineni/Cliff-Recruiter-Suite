import { useEffect, useRef, useState } from "react";
import { TicketHours } from "../../lib/timesheets";
import { COLUMNS, Issue } from "../../lib/board";

const STATUS_LABEL = new Map(COLUMNS.map((c) => [c.key, c.label]));

/** Pick assigned Work Board tickets worked on and split the day's hours across them. */
export default function TicketHoursPicker({
  tickets,
  options,
  loading,
  error,
  onChange,
  required,
}: {
  tickets: TicketHours[];
  options: Issue[];
  loading?: boolean;
  error?: string | null;
  onChange: (next: TicketHours[]) => void;
  required?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const chosen = new Set(tickets.map((t) => t.key));
  const needle = q.trim().toLowerCase();
  const shown = options
    .filter((o) => !chosen.has(o.key))
    .filter((o) => {
      if (!needle) return true;
      return `${o.key} ${o.title} ${STATUS_LABEL.get(o.status) ?? o.status}`.toLowerCase().includes(needle);
    })
    .slice(0, 50);
  const total = tickets.reduce((s, t) => s + (Number(t.hours) || 0), 0);

  const add = (o: Issue) => {
    onChange([...tickets, { issueId: o.id, key: o.key, title: o.title, hours: 0 }]);
    setQ("");
    setOpen(false);
  };
  const setHours = (key: string, v: string) =>
    onChange(tickets.map((t) => (t.key === key ? { ...t, hours: v === "" ? 0 : Number(v) } : t)));
  const remove = (key: string) => onChange(tickets.filter((t) => t.key !== key));

  return (
    <div className="field" style={{ marginBottom: "1rem" }}>
      <label>
        Work Board tickets worked on {required && <span style={{ color: "var(--danger)" }}>*</span>}
      </label>

      {tickets.length > 0 && (
        <div className="table-wrap" style={{ marginBottom: "0.6rem" }}>
          <table className="data">
            <thead>
              <tr>
                <th style={{ width: 100 }}>Ticket</th>
                <th>Title</th>
                <th style={{ width: 110, textAlign: "right" }}>Hours</th>
                <th style={{ width: 44 }}></th>
              </tr>
            </thead>
            <tbody>
              {tickets.map((t) => (
                <tr key={t.key}>
                  <td style={{ fontWeight: 600 }}>{t.key}</td>
                  <td style={{ whiteSpace: "normal" }}>{t.title || "—"}</td>
                  <td>
                    <input
                      type="number"
                      min={0}
                      max={24}
                      step={0.5}
                      value={t.hours || ""}
                      placeholder="0"
                      onChange={(e) => setHours(t.key, e.target.value)}
                      style={{ textAlign: "right" }}
                      aria-label={`Hours on ${t.key}`}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn ghost"
                      style={{ padding: "0.25rem 0.5rem" }}
                      onClick={() => remove(t.key)}
                      aria-label={`Remove ${t.key}`}
                      title="Remove"
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={2} style={{ textAlign: "right", fontWeight: 700 }}>Total</td>
                <td style={{ textAlign: "right", fontWeight: 700, paddingRight: "0.9rem" }}>
                  {Math.round(total * 100) / 100}h
                </td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      <div className="ms" ref={boxRef}>
        <button
          type="button"
          className="ms-btn"
          onClick={() => setOpen((v) => !v)}
          disabled={loading || !!error}
        >
          <span className="ms-summary">
            {loading
              ? "Loading assigned tickets…"
              : error
                ? "Work Board tickets unavailable"
                : tickets.length
                  ? "+ Add another ticket"
                  : "+ Add a Work Board ticket"}
          </span>
          <span className="ms-caret">▾</span>
        </button>
        {open && (
          <div className="ms-panel">
            <input
              className="ms-search"
              placeholder="Search by ticket number (e.g. CLF-12) or title…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              autoFocus
            />
            <div className="ms-list">
              {shown.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  className="ms-item"
                  style={{ width: "100%", textAlign: "left", background: "none", border: "none", cursor: "pointer" }}
                  onClick={() => add(o)}
                >
                  <span>
                    <strong>{o.key}</strong> — {o.title || "Untitled"}
                    <span className="pill grey" style={{ marginLeft: "0.4rem", fontSize: "0.66rem" }}>
                      {STATUS_LABEL.get(o.status) ?? o.status}
                    </span>
                  </span>
                </button>
              ))}
              {shown.length === 0 && (
                <div className="ms-empty">
                  {options.length === 0 ? "No Work Board tickets assigned yet." : "No matches."}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {error ? (
        <p style={{ fontSize: "0.8rem", margin: "0.35rem 0 0", color: "var(--danger)" }}>
          Couldn&#39;t load Work Board tickets — {error}
        </p>
      ) : (
        <p className="muted" style={{ fontSize: "0.8rem", margin: "0.35rem 0 0" }}>
          Work Board tickets assigned to this account. Add at least one and split your hours between them
          {required && " — required to save"}.
        </p>
      )}
      {required && tickets.length === 0 && !error && (
        <p style={{ fontSize: "0.8rem", margin: "0.3rem 0 0", color: "var(--danger)" }}>
          Add at least one ticket before saving.
        </p>
      )}
    </div>
  );
}
