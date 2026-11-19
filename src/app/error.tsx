"use client";
import Link from "next/link";

export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="section wrap" style={{ textAlign: "center" }}>
      <h2>Something went wrong loading this page.</h2>
      <p className="muted">Usually the database was briefly unreachable. Your runs keep going in the background.</p>
      <p style={{ marginTop: 18 }}>
        <button className="btn btn-plum" onClick={reset}>Try again</button>{" "}
        <Link className="link" href="/companies" style={{ marginLeft: 14 }}>Companies →</Link>
      </p>
    </main>
  );
}
