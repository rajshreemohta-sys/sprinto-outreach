"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import Steps from "@/components/Steps";

type Row = { id: string; domain: string; name: string | null; status: string; current_step: number; verdict: string | null; poc: { name?: string; title?: string } | null; sent_status: string | null; error: string | null; lookups_used: number; in_queue?: boolean };
const STEP_NAMES = ["Queued", "Scraping site", "Extracting facts", "Qualifying (agent)", "Finding PoC", "Pain points", "Drafting email", "Sending"];

async function getJSON(url: string, init?: RequestInit) {
  const r = await fetch(url, { cache: "no-store", ...init });
  if (r.status === 401) {
    window.location.href = "/login";
    throw new Error("Not logged in");
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
}

export default function RunPage() {
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [config, setConfig] = useState("");
  const ids = useRef<string[]>([]);

  // On load: check server config, and pick up any run still in progress (e.g. after a refresh).
  useEffect(() => {
    getJSON("/api/health").then((h) => {
      if (h.missing?.length) setConfig(`Server is missing settings: ${h.missing.join(", ")}. Runs are disabled until they're added.`);
      else if (!h.db) setConfig("Database is unreachable right now.");
    }).catch(() => {});
    getJSON("/api/companies?active=1").then((r) => {
      if (r.companies?.length) {
        ids.current = r.companies.map((c: Row) => c.id);
        setRows(r.companies);
        setBusy(true);
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!busy) return;
    let fails = 0;
    const t = setInterval(async () => {
      try {
        const r = await getJSON(`/api/companies?ids=${ids.current.join(",")}`);
        fails = 0;
        setErr("");
        const ordered = ids.current.map((id) => r.companies.find((c: Row) => c.id === id)).filter(Boolean) as Row[];
        setRows(ordered);
        if (ordered.length && ordered.every((c) => !c.in_queue && (c.status === "done" || c.status === "error"))) setBusy(false);
      } catch (e) {
        if (++fails >= 3) setErr(`${(e as Error).message} — still retrying.`);
      }
    }, 2000);
    return () => clearInterval(t);
  }, [busy]);

  async function run() {
    setErr("");
    setNote("");
    const domains = text.split(/[\s,]+/).map((d) => d.trim()).filter(Boolean);
    if (!domains.length) return setErr("Add at least one domain.");
    setStarting(true);
    try {
      const r = await getJSON("/api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains }) });
      const skipped: string[] = [];
      if (r.skipped?.invalid?.length) skipped.push(`not valid: ${r.skipped.invalid.join(", ")}`);
      if (r.skipped?.already_running?.length) skipped.push(`already running: ${r.skipped.already_running.join(", ")}`);
      if (skipped.length) setNote(`Skipped ${skipped.join("; ")}.`);
      const fresh: Row[] = r.companies.map((c: { id: string; domain: string }) => ({ ...c, name: null, status: "queued", current_step: 0, verdict: null, poc: null, sent_status: null, error: null, lookups_used: 0, in_queue: true }));
      const keep = rows.filter((x) => !fresh.some((f) => f.id === x.id) && x.in_queue);
      ids.current = [...keep.map((x) => x.id), ...fresh.map((x) => x.id)];
      setRows([...keep, ...fresh]);
      if (ids.current.length) setBusy(true);
      if (fresh.length) setText("");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setStarting(false);
    }
  }

  return (
    <>
      <section className="hero">
        <div className="hero-in">
          <h1>Find the right companies.<br /><span className="lime">Reach the right people.</span></h1>
          <p>Paste company domains. 2 companies at a time.</p>
          {config && <div className="notice">⚠ {config}</div>}
          <div className="input-card">
            <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder={"acme.com\nexample.io\nstartup.in"} aria-label="Domains, one per line" />
          </div>
          <button className="btn btn-white" onClick={run} disabled={starting || !!config}>
            {starting ? "Starting…" : busy ? "▶ Add to run" : "▶ Run outreach"}
          </button>
          <p className="small" style={{ opacity: .7, marginTop: 10 }}>Up to 10 domains per run. You can close this tab — runs continue on the server.</p>
          {err && <p style={{ color: "#ffb4a8", marginTop: 14 }}>{err}</p>}
          {note && <p style={{ color: "#f3e9c6", marginTop: 10 }}>{note}</p>}
        </div>
      </section>
      <div className="strip">{Array.from({ length: 18 }).map((_, i) => <i key={i} />)}</div>

      {!!rows.length && (
      <section className="section wrap">
        <h2 className="h-center">Live progress, <em>step by step</em></h2>
          <table className="table">
            <thead><tr><th>Company</th><th style={{ width: "46%" }}>7-step pipeline</th><th>Verdict</th><th className="hide-sm">Email</th><th /></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="row">
                  <td><b>{r.name || r.domain}</b><div className="muted small">{r.status === "running" ? STEP_NAMES[r.current_step] + "…" : r.status === "error" ? "Error: " + (r.error ?? "").slice(0, 80) : r.status === "queued" ? "Queued" : r.domain}</div></td>
                  <td><Steps current={r.current_step} status={r.status} verdict={r.verdict} sent={r.sent_status} /></td>
                  <td>{r.verdict ? <span className={`pill pill-${r.verdict}`}>{r.verdict}</span> : <span className={`pill pill-${r.status}`}>{r.status}</span>}</td>
                  <td className="hide-sm">{r.sent_status ? <span className={`pill pill-${r.sent_status}`}>{r.sent_status.replace("_", " ")}</span> : "—"}</td>
                  <td><Link className="link row-link" href={`/companies/${r.id}`} aria-label={`View ${r.domain}`}>Details →</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
      </section>
      )}
    </>
  );
}
