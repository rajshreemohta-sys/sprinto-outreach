// Edge-safe (used by middleware and route handlers). Only derived hashes leave this file, never the password.
export const SESSION_COOKIE = "sprinto_session";

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Cookie value for a logged-in browser (only when APP_PASSWORD is set). Changing it logs everyone out. */
export async function sessionToken(): Promise<string | null> {
  const pw = process.env.APP_PASSWORD;
  return pw ? sha256Hex(`session:v1:${pw}`) : null;
}

/** Secret the app uses to call its own /api/worker. */
export async function workerToken(): Promise<string | null> {
  // Derived from a server-only secret, so it works whether or not the dashboard has a password.
  const secret = process.env.WORKER_SECRET || process.env.APP_PASSWORD || process.env.DATABASE_URL;
  return secret ? sha256Hex(`worker:v1:${secret}`) : null;
}

/** Constant-time string compare (compares hashes so lengths always match). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}
