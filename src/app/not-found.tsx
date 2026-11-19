import Link from "next/link";

export default function NotFound() {
  return (
    <main className="section wrap" style={{ textAlign: "center" }}>
      <h2>Not found</h2>
      <p className="muted">That company or page doesn’t exist (it may have been re-run under a new id).</p>
      <p><Link className="link" href="/companies">Back to Companies →</Link></p>
    </main>
  );
}
