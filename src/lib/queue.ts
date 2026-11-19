import "server-only";
import { claimNext, finishPhase, queueState, updateCompany, escalateRun, getCompany, stepName } from "./db";
import { runPhase1, runPhase2, withTimeout, TimeoutError, RunCtx } from "./pipeline";
import { workerToken } from "./auth";

export const CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.WORKER_CONCURRENCY ?? 2)));
const MAX_ATTEMPTS = 2; // a phase that times out twice is marked as an error, so the queue never jams
export const RUN_MAX_MS = 6 * 60_000; // a whole company run (both phases) never takes longer than this
const CALL_MAX_MS = 280_000; // one phase per serverless call; Vercel's limit is 300s

/**
 * Ask a fresh serverless call of /api/worker to take the next job. It replies immediately and does the work
 * in its own after(), so this fetch returns fast. Failures are ignored: the dashboard's polling re-kicks.
 */
export async function kick(origin: string) {
  const token = await workerToken();
  if (!token) return;
  const headers: Record<string, string> = { "x-worker-key": token };
  // If Vercel Deployment Protection is on, this env var (Protection Bypass for Automation) lets the app reach itself.
  if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) headers["x-vercel-protection-bypass"] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  try {
    await fetch(`${origin}/api/worker`, { method: "POST", headers, signal: AbortSignal.timeout(10_000), cache: "no-store" });
  } catch {
    /* polling will retry */
  }
}

/** Claim one job; returns the job to run, or null if nothing is pending / concurrency is full. */
export async function claim() {
  for (;;) {
    const job = await claimNext(CONCURRENCY);
    if (!job) return null;
    // A call that was cut off twice, or a run already past its 6 minutes → escalated, so nothing stays "running".
    if (job.attempts > MAX_ATTEMPTS || job.elapsedMs > RUN_MAX_MS) {
      const step = (await getCompany(job.id))?.current_step ?? 0;
      await escalateRun(job.id, job.attempts > MAX_ATTEMPTS
        ? `timed out at ${stepName(step)} (the call was cut off ${MAX_ATTEMPTS} times)`
        : `timed out at ${stepName(step)} (run limit ${RUN_MAX_MS / 60_000} min)`, step);
      continue;
    }
    return job;
  }
}

/**
 * Run one phase with a hard time budget: min(time left of the 6-min run, 280s for this call).
 * On timeout the run is stopped (its later writes are blocked) and the company is escalated "timed out at step X".
 */
export async function runJob(job: { id: string; phase: number; elapsedMs?: number }) {
  const t0 = Date.now();
  const ctx: RunCtx = { cancelled: false };
  const budget = Math.min(RUN_MAX_MS - (job.elapsedMs ?? 0), CALL_MAX_MS);
  try {
    if (budget <= 5_000) throw new TimeoutError("no time left in the 6-minute run");
    if (job.phase === 1) {
      const next = await withTimeout(runPhase1(job.id, ctx), budget, "run");
      await finishPhase(job.id, next === "phase2" ? 2 : null);
    } else {
      await withTimeout(runPhase2(job.id, ctx), budget, "run");
      await finishPhase(job.id, null);
    }
  } catch (e) {
    ctx.cancelled = true; // block any late writes (or an email send) from the abandoned run
    if (e instanceof TimeoutError) {
      const step = (await getCompany(job.id))?.current_step ?? 0;
      await escalateRun(job.id, `timed out at ${stepName(step)} (run limit ${RUN_MAX_MS / 60_000} min)`, step);
    } else {
      await updateCompany(job.id, { status: "error", error: (e as Error).message });
      await finishPhase(job.id, null);
    }
  } finally {
    // Visible in Vercel function logs: proves each call stays under the 300s limit.
    console.log(`[worker] company ${job.id} phase ${job.phase} took ${Math.round((Date.now() - t0) / 1000)}s (budget ${Math.round(budget / 1000)}s)`);
  }
}

/** Kick workers if work is waiting and there is spare capacity (called by polling = self-healing). */
export async function kickIfIdle(origin: string) {
  const { pending, active } = await queueState();
  const n = Math.min(pending, CONCURRENCY - active);
  for (let i = 0; i < n; i++) await kick(origin);
}
