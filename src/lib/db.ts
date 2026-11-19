// Server-side only (DATABASE_URL). Not marked "server-only" so startup instrumentation can import it.
import { neon, NeonQueryFunction } from "@neondatabase/serverless";

let wrapped: NeonQueryFunction<false, false> | null = null;

// Network blips (DNS, reset, timeout) shouldn't fail a whole run: retry a query up to 4 times over ~15s.
const TRANSIENT = /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|Error connecting to database|terminating connection|too many connections|50[234]/i;
async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = `${(e as Error)?.message ?? e} ${String((e as { sourceError?: unknown })?.sourceError ?? "")}`;
      if (i >= 4 || !TRANSIENT.test(msg)) throw e;
      await new Promise((r) => setTimeout(r, 750 * 2 ** i));
    }
  }
}

export function sql(): NeonQueryFunction<false, false> {
  if (!wrapped) {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL missing in .env.local");
    const c = neon(process.env.DATABASE_URL);
    const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => retry(() => c(strings, ...values))) as unknown as NeonQueryFunction<false, false>;
    (tag as unknown as { query: unknown }).query = (text: string, params?: unknown[]) => retry(() => c.query(text, params));
    wrapped = tag;
  }
  return wrapped;
}

export type Company = {
  id: string;
  domain: string;
  name: string | null;
  status: string;
  current_step: number;
  verdict: "qualified" | "rejected" | "escalated" | null;
  reasons: string[];
  signals: { signal: string; evidence: string }[];
  checks: { criterion: string; status: string; detail: string }[];
  extracted_data: Record<string, unknown> | null;
  scrape_meta: { pages: { path: string; ok: boolean; chars: number; note?: string }[] } | null;
  lookups: { n: number; field: string; missing: string; query: string; found: string; sources: string[] }[];
  lookups_used: number;
  poc: Poc | null;
  pain_points: { title: string; detail: string; grounded_in: string }[] | null;
  email: { subject: string; body: string; angle: string; hook_signal: string; hook_reason: string } | null;
  sent_status: string | null;
  sent_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  g3: Record<string, unknown> | null;
  next_phase: number | null;
  lease_until: string | null;
  attempts: number;
  run_started_at: string | null;
};

export type Poc = {
  name: string;
  first_name: string;
  title: string;
  email: string;
  confidence: number | null;
  role_bucket: string;
  reason: string;
  skipped: { name: string; title: string; reason: string }[];
  hunter_cached: boolean;
};

const JSON_COLS = new Set(["g3", "reasons", "signals", "checks", "extracted_data", "scrape_meta", "lookups", "poc", "pain_points", "email"]);
const COLS = new Set([...JSON_COLS, "name", "status", "current_step", "verdict", "lookups_used", "sent_status", "sent_at", "error", "next_phase"]);

export async function logDecision(companyId: string, step: number, decision: string, reason: string) {
  await sql()`insert into decision_log (company_id, step, decision, reason) values (${companyId}, ${step}, ${decision}, ${reason})`;
}

export async function updateCompany(id: string, patch: Record<string, unknown>) {
  const keys = Object.keys(patch).filter((k) => COLS.has(k));
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 1}${JSON_COLS.has(k) ? "::jsonb" : ""}`);
  const vals = keys.map((k) => (JSON_COLS.has(k) && patch[k] != null ? JSON.stringify(patch[k]) : patch[k]));
  await sql().query(`update companies set ${sets.join(", ")}, updated_at = now() where id = $${keys.length + 1}`, [...vals, id]);
}

export async function getCompany(id: string): Promise<Company | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const rows = await sql()`select * from companies where id = ${id}`;
  return (rows[0] as Company) ?? null;
}

export async function listCompanies(ids?: string[]): Promise<Company[]> {
  if (ids?.length) return (await sql()`select * from companies where id = any(${ids}::uuid[]) order by created_at`) as Company[];
  return (await sql()`select * from companies order by updated_at desc`) as Company[];
}

export async function getLog(companyId: string) {
  return (await sql()`select * from decision_log where company_id = ${companyId} order by id`) as {
    id: number; step: number; decision: string; reason: string; created_at: string;
  }[];
}

/** Insert or fully reset a company row (re-runs start clean) and clear its log. */
export async function resetCompany(domain: string): Promise<{ id: string; domain: string }> {
  const rows = await sql()`
    insert into companies (domain, next_phase) values (${domain}, 1)
    on conflict (domain) do update set name = null, status = 'queued', current_step = 0, verdict = null, reasons = '[]', signals = '[]', checks = '[]',
      extracted_data = null, scrape_meta = null, lookups = '[]', lookups_used = 0, poc = null, pain_points = null, email = null,
      sent_status = null, sent_at = null, error = null, g3 = null, next_phase = 1, lease_until = null, attempts = 0, run_started_at = null,
      created_at = now(), updated_at = now()
    returning id, domain`;
  await sql()`delete from decision_log where company_id = ${rows[0].id}`;
  await sql()`insert into run_events (domain) values (${domain})`;
  return rows[0] as { id: string; domain: string };
}

/** Delete a company's log entries from `fromStep` onwards (default: all). */
export async function clearLog(companyId: string, fromStep = 1) {
  await sql()`delete from decision_log where company_id = ${companyId} and step >= ${fromStep}`;
}

export async function getHunterCache(domain: string): Promise<unknown | null> {
  const rows = await sql()`select response from hunter_cache where domain = ${domain}`;
  return rows[0]?.response ?? null;
}

export async function setHunterCache(domain: string, response: unknown) {
  await sql()`insert into hunter_cache (domain, response) values (${domain}, ${JSON.stringify(response)}::jsonb)
    on conflict (domain) do update set response = excluded.response`;
}

// ---------- Work queue (each phase runs in its own serverless call; see lib/queue.ts) ----------
export const LEASE_SECONDS = 290; // just under the 300s function limit

/** Atomically claim the next pending phase, if fewer than `concurrency` leases are active. */
export async function claimNext(concurrency: number): Promise<{ id: string; phase: number; attempts: number; elapsedMs: number } | null> {
  const rows = await sql()`
    update companies set lease_until = now() + make_interval(secs => ${LEASE_SECONDS}), attempts = attempts + 1, status = 'running', updated_at = now(),
      run_started_at = coalesce(run_started_at, now())
    where id = (
      select id from companies
      where next_phase is not null and (lease_until is null or lease_until < now())
        and (select count(*) from companies where lease_until > now()) < ${concurrency}
      order by created_at, id
      limit 1
      for update skip locked
    )
    returning id, next_phase, attempts, extract(epoch from now() - run_started_at)::float8 * 1000 as elapsed_ms`;
  const r = rows[0] as { id: string; next_phase: number; attempts: number; elapsed_ms: number } | undefined;
  return r ? { id: r.id, phase: r.next_phase, attempts: r.attempts, elapsedMs: Number(r.elapsed_ms) || 0 } : null;
}

/** Release the lease and move to the next phase (or finish). */
export async function finishPhase(id: string, next: 1 | 2 | null) {
  await sql()`update companies set next_phase = ${next}, lease_until = null, attempts = 0, updated_at = now() where id = ${id}`;
}

export async function queueState(): Promise<{ pending: number; active: number }> {
  const rows = await sql()`select
      count(*) filter (where next_phase is not null and (lease_until is null or lease_until < now()))::int as pending,
      count(*) filter (where lease_until > now())::int as active
    from companies`;
  return rows[0] as { pending: number; active: number };
}

/** Company runs started in the last 24h, re-runs included (one run_events row per enqueue). */
export async function runsLast24h(): Promise<number> {
  const rows = await sql()`select count(*)::int as n from run_events where created_at > now() - interval '24 hours'`;
  return (rows[0] as { n: number }).n;
}

export async function busyDomains(domains: string[]): Promise<string[]> {
  if (!domains.length) return [];
  const rows = await sql()`select domain from companies where domain = any(${domains}::text[]) and next_phase is not null`;
  return rows.map((r) => r.domain as string);
}

/** End a run as escalated with a reason (time limit, interruption). Keeps an already-sent email's status. */
export async function escalateRun(id: string, reason: string, step: number) {
  await sql()`update companies set status = 'done', verdict = 'escalated', next_phase = null, lease_until = null,
      sent_status = case when sent_status = 'sent' then 'sent' else 'not_applicable' end,
      error = ${reason}, reasons = coalesce(reasons, '[]'::jsonb) || jsonb_build_array(${"Escalated: " + reason}::text), updated_at = now()
    where id = ${id}`;
  await logDecision(id, Math.min(7, Math.max(1, step)), "Escalated", reason);
}

const STEP_LABEL = ["queued", "scrape", "extract", "qualify", "find PoC", "pain points", "draft", "send"];
export const stepName = (n: number) => `step ${n} (${STEP_LABEL[n] ?? "?"})`;

/** Any company "running" for more than 10 minutes is stuck (the run cap is 6): mark it escalated. */
export async function sweepStuck(): Promise<number> {
  const rows = await sql()`select id, current_step from companies
    where status = 'running' and coalesce(run_started_at, updated_at) < now() - interval '10 minutes'`;
  for (const r of rows as { id: string; current_step: number }[])
    await escalateRun(r.id, `run interrupted at ${stepName(r.current_step)} (running for more than 10 minutes)`, r.current_step);
  return rows.length;
}
