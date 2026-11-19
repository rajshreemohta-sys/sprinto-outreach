import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, safeEqual, sessionToken, workerToken } from "@/lib/auth";

// Optional password gate (APP_PASSWORD) + an always-locked internal worker endpoint.
export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // The worker endpoint is always locked: only the app itself (with the derived key) may call it.
  if (pathname === "/api/worker") {
    const key = req.headers.get("x-worker-key") ?? "";
    const expected = await workerToken();
    return expected && key && (await safeEqual(key, expected)) ? NextResponse.next() : NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Password is optional. No APP_PASSWORD → the dashboard is open to anyone with the link.
  const session = await sessionToken();
  if (!session) {
    if (pathname === "/login") return NextResponse.redirect(new URL("/", req.url));
    return NextResponse.next();
  }

  if (pathname === "/login" || pathname === "/api/login") return NextResponse.next();
  const cookie = req.cookies.get(SESSION_COOKIE)?.value ?? "";
  if (cookie && (await safeEqual(cookie, session))) return NextResponse.next();

  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Not logged in." }, { status: 401 });
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = pathname === "/" ? "" : `?next=${encodeURIComponent(pathname)}`;
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|robots.txt).*)"],
};
