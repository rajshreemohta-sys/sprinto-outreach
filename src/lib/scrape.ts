import "server-only";

export type Page = { path: string; ok: boolean; chars: number; note?: string; text: string; finalHost?: string };

// /contact (or /contact-us) is read for the HQ / registered office address.
const PATHS = ["", "/about", "/careers", "/security", "/trust", "/contact"];
const MAX_CHARS = 12000;

async function fetchOnce(url: string, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch("https://r.jina.ai/" + url, {
      signal: ctrl.signal,
      headers: { "X-Timeout": "20", Accept: "text/plain" },
    });
  } finally {
    clearTimeout(t);
  }
}

async function fetchPage(domain: string, path: string): Promise<Page> {
  let url = `https://${domain}${path}`;
  let followed = false;
  let lastErr = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchOnce(url, 30000);
      let text = await res.text();
      // When the site redirects (e.g. to www.), Jina's capture through the redirect can be just the
      // cookie-consent overlay. Re-fetch the final URL directly once (same site only), which renders the real page.
      const finalUrl = text.match(/^Final URL:\s*(\S+)/m)?.[1];
      if (res.ok && !followed && finalUrl && finalUrl !== url) {
        const sameSite = (() => { try { return new URL(finalUrl).hostname.replace(/^www\./, "") === domain.replace(/^www\./, ""); } catch { return false; } })();
        if (sameSite) {
          followed = true;
          url = finalUrl;
          const res2 = await fetchOnce(url, 30000);
          if (res2.ok) text = await res2.text();
        }
      }
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`;
        if (res.status >= 500 || res.status === 429) continue; // retry once
        return { path: path || "/", ok: false, chars: 0, note: lastErr, text: "" };
      }
      // Jina flags upstream errors in a "Warning:" header line; treat 404s / tiny pages as "doesn't exist"
      const head = text.slice(0, 600);
      const title = head.match(/^Title:(.*)$/m)?.[1] ?? "";
      if (/Warning: Target URL returned error 4\d\d/i.test(head) || /\b404\b|not found|page doesn.t exist/i.test(title)) {
        return { path: path || "/", ok: false, chars: 0, note: "page not found", text: "" };
      }
      if (/just a moment|attention required|access denied/i.test(title)) {
        lastErr = "blocked by bot protection";
        continue; // retry once, then give up on this page
      }
      if (text.trim().length < 200) return { path: path || "/", ok: false, chars: text.length, note: "near-empty page", text: "" };
      // Drop image/link URLs (they ate most of the budget on badge-heavy trust pages, pushing the actual
      // "SOC 2 Compliant" text past the cut), and give /security and /trust pages a larger budget.
      const lean = text
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\n{3,}/g, "\n\n");
      // Homepage: keep the start AND the footer (registered address / HQ usually sits at the bottom).
      const clipped = /security|trust/.test(path)
        ? lean.slice(0, MAX_CHARS * 3)
        : path === "" && lean.length > MAX_CHARS
          ? `${lean.slice(0, MAX_CHARS - 3000)}\n…\n=== FOOTER ===\n${lean.slice(-3000)}`
          : lean.slice(0, MAX_CHARS);
      const finalHost = (() => { try { return new URL(text.match(/^(?:Final URL|URL Source):\s*(\S+)/m)?.[1] ?? url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return undefined; } })();
      return { path: path || "/", ok: true, chars: clipped.length, text: clipped, finalHost };
    } catch (e) {
      lastErr = (e as Error).name === "AbortError" ? "timeout" : String((e as Error).message);
    }
  }
  return { path: path || "/", ok: false, chars: 0, note: `${lastErr} (after retry)`, text: "" };
}

export async function scrapeDomain(domain: string): Promise<Page[]> {
  const pages = await Promise.all(PATHS.map((p) => fetchPage(domain, p)));
  const c = pages.findIndex((p) => p.path === "/contact");
  if (c >= 0 && !pages[c].ok) {
    const alt = await fetchPage(domain, "/contact-us");
    if (alt.ok) pages[c] = alt;
  }
  return pages;
}
