"use client";
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";

function LoginForm() {
  const next = useSearchParams().get("next");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: pw }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Login failed");
      // Only allow same-site relative paths as the redirect target.
      window.location.href = next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="card card-pad">
      <span className="chip">Internal tool</span>
      <h3>Log in to Outreach Agent</h3>
      <label htmlFor="pw" className="small muted">Password</label>
      <input id="pw" type="password" autoComplete="current-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
      <button className="btn btn-plum" type="submit" disabled={busy || !pw}>{busy ? "Checking…" : "Log in"}</button>
      {err && <p style={{ color: "#b3261e", marginTop: 12 }}>{err}</p>}
    </form>
  );
}

export default function LoginPage() {
  return (
    <main className="login">
      <Suspense fallback={null}><LoginForm /></Suspense>
    </main>
  );
}
