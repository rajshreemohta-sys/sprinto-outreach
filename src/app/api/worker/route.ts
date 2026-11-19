import { NextRequest, NextResponse, after } from "next/server";
import { claim, runJob, kick } from "@/lib/queue";

export const dynamic = "force-dynamic";
export const maxDuration = 300; // one phase per call; phases are budgeted to finish well inside this

// Auth: middleware only lets this through with the x-worker-key header (derived from APP_PASSWORD).
export async function POST(req: NextRequest) {
  const job = await claim();
  if (!job) return NextResponse.json({ idle: true });
  const origin = req.nextUrl.origin;
  after(async () => {
    await runJob(job);
    await kick(origin); // chain: pick up the next phase / company
  });
  return NextResponse.json({ claimed: job.id, phase: job.phase });
}
