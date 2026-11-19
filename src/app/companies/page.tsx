import Link from "next/link";
import { listCompanies, sweepStuck, Company } from "@/lib/db";
import Steps from "@/components/Steps";

export const dynamic = "force-dynamic";

export default async function CompaniesPage() {
  let rows: Company[] = [];
  let error: { message: string } | null = null;
  try { await sweepStuck(); rows = await listCompanies(); } catch (e) { error = { message: (e as Error).message }; }
  const count = (f: (c: Company) => boolean) => rows.filter(f).length;
  const stats = [
    { l: "Processed", n: count((c) => c.status === "done" || c.status === "error") },
    { l: "Qualified", n: count((c) => c.verdict === "qualified") },
    { l: "Rejected", n: count((c) => c.verdict === "rejected") },
    { l: "Escalated", n: count((c) => c.verdict === "escalated") },
    { l: "Sent", n: count((c) => c.sent_status === "sent"), hi: true },
  ];
  return (
    <main className="wrap section">
      <h1 className="h-center">Every company, <em>every decision</em></h1>
      {error && <p style={{ color: "var(--red)" }}>{error.message}</p>}
      <div className="stats" style={{ marginBottom: 28 }}>
        {stats.map((s) => <div key={s.l} className={`stat ${s.hi ? "hi" : ""}`}><div className="n">{s.n}</div><div className="l">{s.l}</div></div>)}
      </div>
      <div className="table-wrap"><table className="table">
        <thead><tr><th>Domain</th><th>Verdict</th><th>Point of contact</th><th className="hide-sm">Pipeline</th><th>Email</th><th /></tr></thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id} className="row">
              <td><b>{c.domain}</b>{c.name && c.name !== c.domain && <div className="muted small">{c.name}</div>}</td>
              <td>{c.verdict ? <span className={`pill pill-${c.verdict}`}>{c.verdict}</span> : <span className={`pill pill-${c.status}`}>{c.status}</span>}</td>
              <td>{c.poc?.name ? <><b>{c.poc.name}</b><div className="muted small">{c.poc.title}</div></> : <span className="muted">—</span>}</td>
              <td className="hide-sm" style={{ minWidth: 220 }}><Steps current={c.current_step} status={c.status} verdict={c.verdict} sent={c.sent_status} /></td>
              <td>{c.sent_status ? <span className={`pill pill-${c.sent_status}`}>{c.sent_status.replace("_", " ")}</span> : "—"}</td>
              <td style={{ whiteSpace: "nowrap" }}><Link className="link row-link" href={`/companies/${c.id}`} aria-label={`View ${c.domain}`}>View →</Link></td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={6} className="muted" style={{ textAlign: "center", padding: 40 }}>No companies yet. <Link className="link" href="/">Run outreach →</Link></td></tr>}
        </tbody>
      </table></div>
    </main>
  );
}
