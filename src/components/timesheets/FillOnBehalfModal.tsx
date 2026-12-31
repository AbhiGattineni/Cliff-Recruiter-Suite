// A manager or admin filling a day someone else missed.
//
// A recruiter can only ever fill today, so once a day closes the only way it
// gets recorded is here. The entry belongs to the recruiter — their hours, their
// index — but it carries who actually typed it, and that is shown everywhere the
// entry appears rather than being buried in the document.

import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { friendlyError } from "../../lib/errors";
import {
  saveTimesheetEntry,
  JobHours,
  BenchHours,
  TicketHours,
  Role,
  timesheetPickersForRole,
} from "../../lib/timesheets";
import { EXPECTED_DAILY_HOURS } from "../../lib/timesheetStats";
import { listOpenJobs } from "../../lib/openJobs";
import { listBenchOptions } from "../../lib/benchOptions";
import { Issue, subscribeIssues } from "../../lib/board";
import JobHoursPicker from "./JobHoursPicker";
import BenchHoursPicker from "./BenchHoursPicker";
import TicketHoursPicker from "./TicketHoursPicker";
import Modal from "../Modal";

export default function FillOnBehalfModal({
  uid,
  name,
  email,
  role,
  date,
  onClose,
}: {
  uid: string;
  name: string;
  email: string;
  role: Role;
  date: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const pickers = timesheetPickersForRole(role);
  const targetEmail = email.trim().toLowerCase();
  const [jobs, setJobs] = useState<JobHours[]>([]);
  const [bench, setBench] = useState<BenchHours[]>([]);
  const [tickets, setTickets] = useState<TicketHours[]>([]);
  const [workedOn, setWorkedOn] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openJobsQ = useQuery({
    queryKey: ["openJobs"],
    queryFn: listOpenJobs,
    staleTime: 10 * 60_000,
    enabled: pickers.jobs,
  });
  const benchOptionsQ = useQuery({
    queryKey: ["benchOptions"],
    queryFn: listBenchOptions,
    staleTime: 10 * 60_000,
    enabled: pickers.bench,
  });

  const [boardIssues, setBoardIssues] = useState<Issue[] | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  useEffect(() => {
    if (!pickers.tickets) return;
    return subscribeIssues(
      (list) => {
        setBoardIssues(list);
        setBoardError(null);
      },
      (e) => setBoardError(friendlyError(e))
    );
  }, [pickers.tickets]);
  const assignedTickets = useMemo(
    () => (boardIssues ?? []).filter((i) => (i.assignee ?? "").trim().toLowerCase() === targetEmail),
    [boardIssues, targetEmail]
  );

  const total =
    Math.round(
      (jobs.reduce((s, j) => s + (Number(j.hours) || 0), 0) +
        bench.reduce((s, b) => s + (Number(b.hours) || 0), 0) +
        tickets.reduce((s, t) => s + (Number(t.hours) || 0), 0)) *
        100
    ) / 100;
  const incomplete =
    jobs.some((j) => !(Number(j.hours) > 0)) ||
    bench.some((b) => !(Number(b.hours) > 0)) ||
    tickets.some((t) => !(Number(t.hours) > 0));
  const canSave = jobs.length + bench.length + tickets.length > 0 && total > 0 && !incomplete;

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      await saveTimesheetEntry(date, total, workedOn, jobs, uid, bench, tickets);
      await qc.invalidateQueries({ queryKey: ["teamTimesheets"] });
      await qc.invalidateQueries({ queryKey: ["myTimesheets"] });
      onClose();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open title={`Fill ${date} for ${name}`} onClose={onClose}>
      <div className="alert info" style={{ fontSize: "0.85rem" }}>
        You are filling this day on {name}&#39;s behalf. The hours count as theirs, and the entry will
        show that you added it. An existing entry can&#39;t be overwritten this way.
      </div>
      {error && <div className="alert error">{error}</div>}

      <div className="field">
        <label>
          Hours <span className="muted" style={{ fontWeight: 400 }}>— {EXPECTED_DAILY_HOURS}h expected</span>
        </label>
        <input type="number" value={total || ""} placeholder="0" disabled readOnly />
        <span className="muted" style={{ fontSize: "0.78rem" }}>
          Total from the items logged below.
        </span>
      </div>

      {pickers.jobs && (
        <JobHoursPicker
          jobs={jobs}
          options={openJobsQ.data ?? []}
          loading={openJobsQ.isLoading}
          error={openJobsQ.error ? friendlyError(openJobsQ.error) : null}
          onChange={setJobs}
          required={bench.length === 0 && tickets.length === 0}
        />
      )}

      {pickers.bench && (
        <BenchHoursPicker
          bench={bench}
          options={benchOptionsQ.data ?? []}
          loading={benchOptionsQ.isLoading}
          error={benchOptionsQ.error ? friendlyError(benchOptionsQ.error) : null}
          onChange={setBench}
          required={jobs.length === 0 && tickets.length === 0}
        />
      )}

      {pickers.tickets && (
        <TicketHoursPicker
          tickets={tickets}
          options={assignedTickets}
          loading={boardIssues === null && !boardError}
          error={boardError}
          onChange={setTickets}
          required={jobs.length === 0 && bench.length === 0}
        />
      )}

      <div className="field">
        <label>Notes (optional)</label>
        <textarea
          rows={3}
          style={{ minHeight: 70 }}
          placeholder="What they worked on, or why this is being filled late."
          value={workedOn}
          onChange={(e) => setWorkedOn(e.target.value)}
        />
      </div>

      {incomplete && (
        <p style={{ fontSize: "0.82rem", color: "var(--danger)" }}>
          Enter hours for every item added, or remove the ones you haven&#39;t.
        </p>
      )}

      <div style={{ display: "flex", gap: "0.5rem", justifyContent: "flex-end" }}>
        <button className="btn ghost" onClick={onClose} disabled={saving}>
          Cancel
        </button>
        <button className="btn" onClick={submit} disabled={saving || !canSave}>
          {saving ? <span className="spinner" /> : `Save for ${name}`}
        </button>
      </div>
    </Modal>
  );
}
