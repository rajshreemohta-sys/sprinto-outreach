import { NextResponse } from "next/server";
import { missingEnv } from "@/lib/env";
import { sql } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Names of missing settings + a DB ping. Never returns values. */
export async function GET() {
  const missing = missingEnv();
  let db = false;
  try { await sql()`select 1`; db = true; } catch { db = false; }
  return NextResponse.json({ ok: !missing.length && db, missing, db });
}
