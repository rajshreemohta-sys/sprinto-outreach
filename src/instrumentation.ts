// Runs once when a server instance starts (locally and on each Vercel cold start).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { sweepStuck } = await import("./lib/sweep");
    const n = await sweepStuck();
    console.log(`[startup] stuck-run sweep: ${n} run(s) marked escalated`);
  } catch (e) {
    console.error("[startup] stuck-run sweep failed", e);
  }
}
