import Link from "next/link";
import { Fragment } from "react";
import { notFound } from "next/navigation";
import { getCompany, getLog } from "@/lib/db";
import Steps from "@/components/Steps";

export const dynamic = "force-dynamic";

const FIELDS: [string, string][] = [
  ["is_b2b_saas", "B2B SaaS"], ["product_summary", "Product"], ["funding_stage", "Funding stage"], ["recent_funding", "Recent funding"],
  ["employee_count_estimate", "Employees (est.)"], ["hq_country", "HQ"], ["markets", "Markets"], ["customer_types", "Customer types"],
  ["enterprise_or_regulated_customers", "Enterprise / regulated buyers"], ["notable_customers", "Notable customers"], ["trust_page_found", "Trust page"],
  ["certifications_listed", "Certifications"], ["compliance_in_progress", "Compliance in progress"], ["security_hiring", "Security hiring"],
  ["expansion_signals", "Expansion"], ["uses_sprinto", "Already on Sprinto"],
];
const ICON: Record<string, string> = { pass: "✓", soft_pass: "~", fail: "✕", unknown: "?" };

function Val({ v }: { v: unknown }) {
  const s = String(v ?? "unknown");
  if (s.toLowerCase() === "unknown") return <span className="unknown">unknown</span>;
  if (s === "true") return <>Yes</>;
  if (s === "false") return <>No</>;
  return <>{s}</>;
}

/** Render text with long URLs collapsed into short "site ↗" links so they can't blow out the layout. */
function Linked({ text }: { text: string }) {
  const parts = String(text ?? "").split(/(https?:\/\/[^\s)\]]+)/g);
  return <>{parts.map((p, i) => {
    if (!/^https?:\/\//.test(p)) return <Fragment key={i}>{p}</Fragment>;
    let host = "source";
    try { host = new URL(p).hostname.replace(/^www\./, ""); } catch {}
    if (/vertexaisearch|grounding-api-redirect/.test(host + p)) host = "source";
    return <a key={i} href={p} target="_blank" rel="noreferrer" className="link" style={{ fontWeight: 500 }}>{host} ↗</a>;
  })}</>;
}

export default async function Detail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const c = await getCompany(id);
  if (!c) notFound();
  const log = await getLog(id);
  const d = (c.extracted_data ?? {}) as Record<string, unknown>;
  const evidence = (d.evidence as { field: string; quote: string; page: string }[] | undefined) ?? [];
  const whyTitle = c.verdict === "qualified" ? "Why it qualified" : c.verdict === "rejected" ? "Why it was rejected" : c.verdict === "escalated" ? "Why it was escalated" : "Qualification";
  const poc = c.poc;

  return (
    <main className="wrap section" style={{ paddingTop: 32 }}>
      <p className="small" style={{ marginBottom: 14 }}><Link className="link" href="/companies">← All companies</Link></p>

      {/* Header */}
      <div className="card card-plum card-pad brackets" style={{ marginBottom: 28 }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 16, flexWrap: "wrap", alignItems: "flex-start" }}>
          <div>
            <span className="chip" style={{ background: "rgba(255,255,255,.12)", color: "var(--lime)" }}>{c.domain}</span>
            <h1 style={{ fontSize: 40, letterSpacing: "-0.04em", fontWeight: 500, margin: "12px 0 6px" }}>{c.name || c.domain}</h1>
            <p className="muted" style={{ margin: 0, maxWidth: 620 }}>{String(d.product_summary ?? "") !== "unknown" ? String(d.product_summary ?? "") : ""}</p>
          </div>
          <div style={{ textAlign: "right" }}>
            {c.verdict ? <span className={`pill pill-${c.verdict}`} style={{ fontSize: 15, padding: "7px 16px" }}>{c.verdict}</span> : <span className={`pill pill-${c.status}`}>{c.status}</span>}
            <div className="muted small" style={{ marginTop: 10 }}>Lookups used: {c.lookups_used}/3</div>
            {c.sent_status && <div style={{ marginTop: 8 }}><span className={`pill pill-${c.sent_status}`} style={c.sent_status === "sent" ? { background: "var(--lime)", color: "var(--plum)" } : {}}>{c.sent_status.replace("_", " ")}</span></div>}
          </div>
        </div>
        <div style={{ marginTop: 24 }}><Steps current={c.current_step} status={c.status} verdict={c.verdict} sent={c.sent_status} onPlum /></div>
        {c.error && <p style={{ color: "#ffb4a8", marginBottom: 0 }}>Error: {c.error}</p>}
      </div>

      {/* Found + Why */}
      <div className="card grid2" style={{ marginBottom: 28 }}>
        <div className="card-pad">
          <span className="chip">Step 1–2 · Scrape & extract</span>
          <h3>What we found</h3>
          <div className="kv">
            {FIELDS.map(([k, label]) => (<Fragment key={k}><div className="k">{label}</div><div><Val v={d[k]} /></div></Fragment>))}
          </div>
          <p className="small muted" style={{ marginTop: 14 }}>
            Pages: {c.scrape_meta?.pages.map((p) => <span key={p.path} style={{ marginRight: 10 }}>{p.ok ? "✓" : "✕"} {p.path}{!p.ok && p.note ? ` (${p.note})` : ""}</span>)}
          </p>
          {!!evidence.length && (
            <details className="small"><summary className="link" style={{ cursor: "pointer" }}>Evidence quotes ({evidence.length})</summary>
              {evidence.map((e, i) => <p key={i} className="muted">“<Linked text={e.quote} />” <i>— {e.field}, <Linked text={e.page} /></i></p>)}
            </details>
          )}
        </div>
        <div className="card-pad" style={{ background: "#fdf8f5" }}>
          <span className="chip">Step 3 · Qualify</span>
          <h3>{whyTitle}</h3>
          {c.reasons?.map((r, i) => <p key={i} style={{ margin: "0 0 10px", fontSize: 15 }}>{r}</p>)}
          <ul className="checks" style={{ marginTop: 10 }}>
            {c.checks?.map((ch, i) => (
              <li key={i}><span className={`ic ic-${ch.status}`}>{ICON[ch.status] ?? "?"}</span><div><b>{ch.criterion}</b><div className="muted small">{ch.detail}</div></div></li>
            ))}
          </ul>
          {!!c.signals?.length && <>
            <h4 style={{ margin: "22px 0 10px", fontWeight: 600 }}>Ready-now signals</h4>
            {c.signals.map((s, i) => <div key={i} className="signal"><b>{s.signal.replace(/_/g, " ")}</b><span className="muted"><Linked text={s.evidence} /></span></div>)}
          </>}
        </div>
      </div>

      {/* Agent decisions */}
      <div className="card card-pad" style={{ marginBottom: 28 }}>
        <span className="chip">Step 3 · Agent loop</span>
        <h3>How the agent decided <span className="muted" style={{ fontSize: 15 }}>· {c.lookups_used} of 3 lookups used</span></h3>
        {!c.lookups?.length && <p className="muted">No web lookups needed — the website gave enough to decide (or a deciding fact already failed).</p>}
        {c.lookups?.map((l) => (
          <div key={l.n} className="lookup">
            <div><span className="n">{l.n}</span><b>Missing:</b> {l.missing}</div>
            <div style={{ marginTop: 6 }}><b>Searched:</b> {l.query}</div>
            <div style={{ marginTop: 6 }}><b>Found:</b> <Linked text={l.found} /></div>
            {!!l.sources?.length && <div className="small muted" style={{ marginTop: 6 }}>Sources: {l.sources.map((src, k) => {
              const [title, uri] = src.includes(" — ") ? src.split(" — ") : [src, src];
              return <a key={k} href={uri} target="_blank" rel="noreferrer" className="link" style={{ marginRight: 10, fontWeight: 500 }}>{title.length > 40 ? title.slice(0, 40) + "…" : title} ↗</a>;
            })}</div>}
          </div>
        ))}
      </div>

      {/* PoC */}
      {poc && (
        <div className="card grid2" style={{ marginBottom: 28 }}>
          <div className="card-pad">
            <span className="chip">Step 4 · Find PoC</span>
            <h3>Who we’re emailing</h3>
            {poc.name ? <>
              <div style={{ fontSize: 24, fontWeight: 500, letterSpacing: "-0.02em" }}>{poc.name}</div>
              <div className="muted">{poc.title} · {poc.email}{poc.confidence != null ? ` · ${poc.confidence}% confidence` : ""}</div>
              <p style={{ marginTop: 16 }}><b>Why this person:</b> {poc.reason}</p>
              <p className="small muted">Hunter: {poc.hunter_cached ? "served from cache (no credit used)" : "fresh call, now cached"}</p>
            </> : <p>{poc.reason}</p>}
          </div>
          <div className="card-pad" style={{ background: "#fdf8f5" }}>
            <h4 style={{ margin: "0 0 10px", fontWeight: 600 }}>Who we skipped ({poc.skipped?.length ?? 0})</h4>
            <ul className="checks">
              {poc.skipped?.map((s, i) => <li key={i}><span className="ic ic-unknown">–</span><div><b>{s.name}</b> <span className="muted small">{s.title}</span><div className="muted small">{s.reason}</div></div></li>)}
            </ul>
          </div>
        </div>
      )}

      {/* Pain points */}
      {c.pain_points && (
        <>
          <h2 className="h-center" style={{ fontSize: 28, marginTop: 40 }}>Two pains for <em>{poc?.first_name ?? "them"}</em></h2>
          <div className="card grid2" style={{ marginBottom: 28 }}>
            {c.pain_points.map((p, i) => (
              <div key={i} className="pain">
                <div className="num">PAIN 0{i + 1}</div>
                <h3 style={{ marginTop: 6 }}>{p.title}</h3>
                <p style={{ margin: "0 0 10px" }}>{p.detail}</p>
                <p className="small muted" style={{ margin: 0 }}><b>Grounded in:</b> {p.grounded_in}</p>
              </div>
            ))}
          </div>
        </>
      )}

      {/* Email */}
      {c.email && (
        <div className="card card-plum card-pad brackets" style={{ marginBottom: 28 }}>
          <span className="chip" style={{ background: "rgba(255,255,255,.12)", color: "var(--lime)" }}>Step 6–7 · Draft & send</span>
          <h3>The email</h3>
          <div className="email-meta">Angle: <b style={{ color: "var(--lime)" }}>{c.email.angle}</b> · Hook: {c.email.hook_signal}</div>
          <div className="email-meta">Why this hook: {c.email.hook_reason}</div>
          <div className="email"><b>Subject: {c.email.subject}</b>{"\n\n"}{c.email.body}</div>
          <p style={{ marginBottom: 0 }}>
            Status: <span className={`pill pill-${c.sent_status}`} style={c.sent_status === "sent" ? { background: "var(--lime)", color: "var(--plum)" } : {}}>{c.sent_status?.replace("_", " ")}</span>
            <span className="muted small" style={{ marginLeft: 10 }}>{c.sent_at ? `Sent ${new Date(c.sent_at).toLocaleString()} to your inbox (MY_EMAIL), never to the prospect.` : ""}</span>
          </p>
        </div>
      )}

      {/* Decision log */}
      <div className="card card-pad log">
        <span className="chip">Audit trail</span>
        <h3>Decision log</h3>
        <ul>
          {log?.map((l) => (
            <li key={l.id}><b>Step {l.step} · {l.decision}</b> <span className="muted">— <Linked text={l.reason} /></span> <span className="muted small">({new Date(l.created_at).toLocaleTimeString()})</span></li>
          ))}
        </ul>
      </div>
    </main>
  );
}
