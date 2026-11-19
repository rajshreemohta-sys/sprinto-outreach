import { NextRequest, NextResponse, after } from "next/server";
import { enqueue, cleanDomains, MAX_DOMAINS_PER_RUN } from "@/lib/pipeline";
import { busyDomains, queueState, runsLast24h } from "@/lib/db";
import { kickIfIdle } from "@/lib/queue";
import { missingEnv } from "@/lib/env";

export const dynamic = "force-dynamic";
const MAX_QUEUE = 30;
// Safety cap so a shared link can't burn the Gemini / Hunter / Resend quotas. Override with DAILY_RUN_LIMIT.
const DAILY_LIMIT = Number(process.env.DAILY_RUN_LIMIT ?? 40);

export async function POST(req: NextRequest) {
  const missing = missingEnv();
  if (missing.length) return NextResponse.json({ error: `Server not configured: missing ${missing.join(", ")}.` }, { status: 503 });

  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Send JSON: { domains: [...] }" }, { status: 400 }); }
  const raw = (body as { domains?: unknown })?.domains;
  const list = (Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,]+/)).map(String).slice(0, 200);
  const { valid, invalid } = cleanDomains(list);
  if (!valid.length) return NextResponse.json({ error: invalid.length ? `Not valid domains: ${invalid.slice(0, 5).join(", ")}` : "Add at least one domain." }, { status: 400 });
  if (valid.length > MAX_DOMAINS_PER_RUN) return NextResponse.json({ error: `Max ${MAX_DOMAINS_PER_RUN} domains per run (you sent ${valid.length}).` }, { status: 400 });

  try {
    const busy = await busyDomains(valid);
    const todo = valid.filter((d) => !busy.includes(d));
    const { pending, active } = await queueState();
    if (pending + active + todo.length > MAX_QUEUE) return NextResponse.json({ error: "Queue is full — wait for the current runs to finish." }, { status: 429 });
    const used = await runsLast24h();
    if (used + todo.length > DAILY_LIMIT)
      return NextResponse.json({ error: `Daily limit reached: ${used} of ${DAILY_LIMIT} company runs used in the last 24 hours. Try again later.` }, { status: 429 });
    const rows = await enqueue(todo);
    const origin = req.nextUrl.origin;
    after(() => kickIfIdle(origin));
    return NextResponse.json({ companies: rows, skipped: { invalid, already_running: busy } });
  } catch (e) {
    console.error("run failed", e);
    return NextResponse.json({ error: "Could not start the run (database error). Try again." }, { status: 500 });
  }
}
