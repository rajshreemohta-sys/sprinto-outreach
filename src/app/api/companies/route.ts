import { NextRequest, NextResponse, after } from "next/server";
import { listCompanies, sql, sweepStuck } from "@/lib/db";
import { kickIfIdle } from "@/lib/queue";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const ids = sp.get("ids")?.split(",").filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 50);
  try {
    await sweepStuck(); // any run "running" > 10 min → escalated ("run interrupted")
    let rows;
    if (sp.get("active") === "1") rows = await sql()`select * from companies where next_phase is not null order by created_at`;
    else rows = await listCompanies(ids);
    const companies = (rows as Awaited<ReturnType<typeof listCompanies>>).map(({ id, domain, name, status, current_step, verdict, poc, sent_status, error, lookups_used, updated_at, next_phase }) => ({
      id, domain, name, status, current_step, verdict, poc: poc ? { name: poc.name, title: poc.title } : null, sent_status, error, lookups_used, updated_at, in_queue: next_phase != null,
    }));
    // Self-healing: while anyone watches progress, restart workers if a chain broke or a lease expired.
    if (companies.some((c) => c.in_queue)) {
      const origin = req.nextUrl.origin;
      after(() => kickIfIdle(origin).catch(() => {}));
    }
    return NextResponse.json({ companies });
  } catch (e) {
    console.error("companies failed", e);
    return NextResponse.json({ error: "Database unavailable. Retrying…" }, { status: 503 });
  }
}
