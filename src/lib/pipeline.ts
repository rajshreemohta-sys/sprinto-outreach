import "server-only";
import { logDecision, updateCompany, getCompany, resetCompany, clearLog, Company, Poc } from "./db";
import { geminiJSON, geminiGrounded } from "./gemini";
import { scrapeDomain } from "./scrape";
import { hunterDomainSearch, parseEmployees, pickPoc } from "./hunter";
import { sendToMe } from "./mailer";

/** The ONLY statements about Sprinto an email may make, word for word. */
export const APPROVED_CLAIMS = ["SOC 2 ready in weeks, not months", "200+ frameworks", "trusted by 4,000+ companies"] as const;

export const STEPS = ["Scrape", "Extract", "Qualify", "Find PoC", "Pain points", "Draft", "Send"] as const;

const U = "unknown";
const str = (d: string) => ({ type: "string", description: d });

// ---------- Step 2 schema ----------
const EXTRACT_FIELDS = {
  company_name: str("Company name as shown on the site"),
  is_b2b_saas: { type: "string", enum: ["true", "false", U], description: "Sells software-as-a-service to businesses (incl. fintech/healthtech SaaS)" },
  product_summary: str("1–2 sentence plain summary of what they sell and to whom"),
  funding_stage: str("e.g. Pre-seed, Seed, Series A, Series B, Series C, Series D+, Public, Bootstrapped, or unknown"),
  recent_funding: str("Most recent funding round + date if stated, else unknown"),
  employee_count_estimate: str("Number or range, e.g. '80' or '50-100', only if supported by the text, else unknown"),
  hq_country: str("Country of headquarters. Check the footer, registered office / registered address, contact page, office addresses marked HQ/Headquarters, and Indian company identifiers (CIN, GSTIN → India). Else unknown"),
  markets: str("Markets/regions they sell into, comma-separated, else unknown"),
  customer_types: str("Who their customers are (segments/industries), else unknown"),
  enterprise_or_regulated_customers: { type: "string", enum: ["true", "false", U], description: "Sells to enterprises or regulated industries (BFSI, healthcare, govt, etc.)" },
  notable_customers: str("Named customer logos/case studies, comma-separated, else unknown"),
  trust_page_found: { type: "string", enum: ["true", "false", U], description: "A trust/security page with compliance info exists" },
  certifications_listed: str("Certifications/attestations explicitly listed (SOC 2 Type I/II, ISO 27001, GDPR, HIPAA, PCI...), 'none' if a security page exists but lists none, else unknown"),
  compliance_in_progress: str("Any 'SOC 2 in progress' / audit underway statements, else unknown"),
  security_hiring: str("Open security/compliance/GRC/IT roles seen on careers page, 'none' if careers page has none, else unknown"),
  expansion_signals: str("US/EU/new-market expansion signals, else unknown"),
  uses_sprinto: { type: "string", enum: ["true", "false", U], description: "Explicit evidence they already use Sprinto (e.g. Sprinto-powered trust center)" },
  evidence: { type: "array", items: { type: "object", properties: { field: { type: "string" }, quote: { type: "string" }, page: { type: "string" } }, required: ["field", "quote", "page"] }, description: "Short verbatim quotes backing key fields" },
};
const EXTRACT_SCHEMA = { type: "object", properties: EXTRACT_FIELDS, required: Object.keys(EXTRACT_FIELDS) };
type Extracted = Record<Exclude<keyof typeof EXTRACT_FIELDS, "evidence">, string> & { evidence: { field: string; quote: string; page: string }[]; certifications_detail?: CertDetail };

// ---------- Step 3 schema ----------
// Certifications are not here: G3 decides when they need a lookup (and that lookup goes first).
const DECIDING = ["is_b2b_saas", "funding_stage", "employee_count_estimate", "enterprise_or_regulated_customers"] as const;
const QUALIFY_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["lookup", "decide"] },
    lookup_field: { type: "string", description: "If action=lookup: which deciding field to research" },
    lookup_query: { type: "string", description: "If action=lookup: the web search question to ask" },
    verdict: { type: "string", enum: ["qualified", "rejected", "escalated", "none"] },
    reject_type: {
      type: "string",
      enum: ["hard", "soft", "n/a"],
      description: "If verdict=rejected: 'hard' = not SaaS, existing Sprinto customer, or already certified for everything its buyers need; 'soft' = funding stage, headcount, or buyer type outside the band. Otherwise 'n/a'.",
    },
    checks: {
      type: "array",
      items: {
        type: "object",
        properties: { criterion: { type: "string" }, status: { type: "string", enum: ["pass", "soft_pass", "fail", "unknown"] }, detail: { type: "string" } },
        required: ["criterion", "status", "detail"],
      },
    },
    reasons: { type: "array", items: { type: "string" } },
    signals: { type: "array", items: { type: "object", properties: { signal: { type: "string" }, evidence: { type: "string" } }, required: ["signal", "evidence"] } },
  },
  required: ["action", "verdict", "reject_type", "checks", "reasons", "signals"],
};
type QualifyOut = {
  action: "lookup" | "decide";
  lookup_field?: string;
  lookup_query?: string;
  verdict: "qualified" | "rejected" | "escalated" | "none";
  reject_type?: "hard" | "soft" | "n/a";
  checks: Company["checks"];
  reasons: string[];
  signals: Company["signals"];
};

const ICP = `Sprinto ICP (compliance automation: SOC 2, ISO 27001, GDPR, HIPAA...):
1. B2B SaaS (fintech/healthtech SaaS count). Not SaaS (agency, services, hardware, marketplace, consumer app) → reject.
2. Funding stage Series A–C. Seed/Series D+/public/bootstrapped = fail unless other evidence strongly suggests fit.
3. ~30–250 employees as a SOFT band: near the edges (e.g. 20–30, 250–350) can still soft_pass; far outside (e.g. <15, >500) fails.
4. Sells to enterprises or regulated industries (BFSI, healthcare, govt, insurance...).
5. Certification gate (G3) — decided strictly BY CODE and given to you below as PASS, FAIL or UNKNOWN. Do not re-judge it. G3 FAIL → reject (hard). G3 PASS → criterion 5 passes. G3 UNKNOWN → the company cannot be qualified (code escalates it).
6. Existing Sprinto customer → reject.
Geography NEVER decides qualification (record it only as a signal).
Ready-now signals to record if present: recent funding (ONLY if a funding date within the last 12 months is stated with a source; otherwise do not list it), enterprise/BFSI customers, security/compliance hiring, no trust page or "SOC 2 in progress", US/EU expansion, India DPDP relevance (Indian company handling personal data).`;

// ---------- Certifications: per-certification state, never inferred from silence ----------
// held     = a source states the company holds it
// not_held = a source states it's in progress / not held, or a full certification list on the company's own
//            trust/security page leaves it out
// unknown  = nothing found. "Not found" is NEVER treated as "holds none".
type Tri = "held" | "not_held" | "unknown";
export type CertDetail = {
  soc2: Tri; iso: Tri; gdpr: Tri; hipaa: Tri; dpdp: Tri;
  held: string[]; in_progress: string[]; conflict: string | null;
  domains: string[]; sources: string[]; note: string; looked_up: boolean;
};
const CERT_CANON: [keyof Pick<CertDetail, "soc2" | "iso" | "gdpr" | "hipaa" | "dpdp">, string, RegExp][] = [
  // "AICPA" / "AICPA SOC" badges are SOC 2 badges (unless they explicitly say SOC 1 or SOC 3).
  ["soc2", "SOC 2", /soc\s*-?\s*(2|ii)(?![0-9i])|aicpa(?![\s\S]{0,12}soc\s*-?\s*(1|3|i|iii)(?![0-9i]))/i],
  ["iso", "ISO 27001", /iso\s*\/?\s*(iec\s*)?27001/i],
  ["gdpr", "GDPR", /gdpr/i],
  ["hipaa", "HIPAA", /hipaa/i],
  ["dpdp", "DPDP", /dpdp|digital personal data protection/i],
];
export const canonCert = (n: string) => CERT_CANON.find(([, , re]) => re.test(n))?.[1] ?? n.trim();
// "SOC" with no type (e.g. a bare "SOC" badge, "SOC compliant") is ambiguous about SOC 2.
export const AMBIGUOUS_SOC = /\bSOC\b(?!\s*-?\s*(1|2|3|i{1,3})(?![0-9a-z]))/i;
const SOC_CONTEXT = new RegExp(`.{0,30}${AMBIGUOUS_SOC.source}.{0,30}`, "i");
const SOC_1_OR_3 = /soc\s*-?\s*(1|3|i|iii)(?![0-9i])/i;

/** Starting point from the site extraction: only POSITIVE statements count; everything else is unknown. */
function certDetailFromExtraction(listed: string): CertDetail {
  const d: CertDetail = { soc2: "unknown", iso: "unknown", gdpr: "unknown", hipaa: "unknown", dpdp: "unknown", held: [], in_progress: [], conflict: null, domains: [], sources: [], note: "From website extraction only.", looked_up: false };
  for (const [k, label, re] of CERT_CANON) if (re.test(String(listed ?? ""))) { d[k] = "held"; d.held.push(label); }
  return d;
}

function certFlags(certs: string) {
  const s = String(certs ?? "");
  return Object.fromEntries(CERT_CANON.map(([k, , re]) => [k, re.test(s)])) as Record<"soc2" | "iso" | "gdpr" | "hipaa" | "dpdp", boolean>;
}

// ---------- Quotes: must be exact text from fetched page content ----------
// Only formatting is normalised (whitespace, markdown markers, curly quotes). Wording and case must match.
const plain = (x: string) => String(x ?? "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[*_`#>|]/g, "").replace(/\s+/g, " ").trim();
export function isVerbatim(quote: string, pageText: string) {
  const q = plain(quote);
  return q.length >= 3 && plain(pageText).includes(q);
}

// ---------- G3: certification gate (pass / fail / unknown) ----------
type G3 = { status: "pass" | "fail" | "unknown"; rule: string; detail: string; pitch: string; new_need?: "GDPR" | "HIPAA" | "DPDP"; source?: string; needs_hq?: boolean };
type Source = { label: string; text: string; kind?: "page" | "summary" };

/**
 * Pass: no SOC 2 (sourced), OR holds one of SOC 2 / ISO 27001 and the other is sourced as not held,
 *       OR holds both AND a SOURCED new need (EU → GDPR, US healthcare → HIPAA, India-HQ with Indian personal data and no DPDP stated → DPDP).
 * Fail: holds SOC 2 + ISO 27001 and no sourced new need.
 * Unknown: sources conflict, or not enough is known (nothing found ≠ holds none) → the company is escalated, never qualified.
 */
async function certificationGate(company: string, data: Extracted, cd: CertDetail, sources: Source[]): Promise<G3> {
  const state = `SOC 2: ${cd.soc2}, ISO 27001: ${cd.iso}${cd.held.length ? `; holds ${cd.held.join(", ")}` : ""}${cd.in_progress.length ? `; in progress: ${cd.in_progress.join(", ")}` : ""}`;
  if (cd.conflict) return { status: "unknown", rule: "Sources conflict on certifications", detail: `${cd.conflict} (${state}).`, pitch: "" };
  if (cd.soc2 === "not_held")
    return { status: "pass", rule: "SOC 2 not held (sourced)", detail: `${state}. ${cd.note}`, pitch: cd.iso === "held" ? "Adding SOC 2 (they already hold ISO 27001; do not pitch ISO 27001)" : cd.iso === "not_held" ? "Getting SOC 2 done (their first security attestation for enterprise buyers)" : "Getting SOC 2 done (what enterprise buyers ask for in security reviews)" };
  if (cd.soc2 === "held" && cd.iso === "not_held")
    return { status: "pass", rule: "Holds SOC 2 but not ISO 27001 (sourced)", detail: `${state}. ${cd.note}`, pitch: "Adding ISO 27001 (they already hold SOC 2; do not pitch SOC 2)" };
  if (!(cd.soc2 === "held" && cd.iso === "held"))
    return { status: "unknown", rule: "Certifications unknown", detail: `Not enough sourced information to apply G3 (${state}). Nothing found is not treated as "holds none".`, pitch: "" };

  // Holds both → only a sourced new framework need can pass.
  const res = await geminiJSON<{ need: "GDPR" | "HIPAA" | "DPDP" | "none"; source_index: number; evidence: string }>(
    `${company} already holds SOC 2 and ISO 27001. Decide if there is a SOURCED new framework need. Allowed needs ONLY:
- "GDPR": the company is entering / expanding into the EU (not merely mentioning Europe).
- "HIPAA": the company is entering US healthcare (selling to US healthcare providers/payers or handling US PHI).
- "DPDP": the company is headquartered in India AND processes personal data of Indian individuals AND states no DPDP compliance.
Return the need, the index of the ONE source below that states it (source_index), and a short verbatim evidence quote from that source. If no source clearly states it, return need "none" and source_index -1. Do not infer from general knowledge.
Company data: ${JSON.stringify({ hq_country: data.hq_country, markets: data.markets, customer_types: data.customer_types, expansion_signals: data.expansion_signals, certifications_listed: data.certifications_listed })}
Sources:
${sources.map((s, i) => `[${i}] ${s.label}\n${s.text.slice(0, 2500)}`).join("\n\n")}`,
    { type: "object", properties: { need: { type: "string", enum: ["GDPR", "HIPAA", "DPDP", "none"] }, source_index: { type: "integer" }, evidence: { type: "string" } }, required: ["need", "source_index", "evidence"] },
    "You are a strict compliance analyst. You only accept needs stated in the given sources.",
    0,
  );
  const src = sources[res.source_index];
  const hqIndia = /india/i.test(String(data.hq_country));
  // The evidence must be an exact quote from a fetched page (a search summary is not a quote).
  const valid =
    res.need !== "none" && !!src && src.kind !== "summary" && isVerbatim(res.evidence, src.text) &&
    ((res.need === "GDPR" && cd.gdpr !== "held") || (res.need === "HIPAA" && cd.hipaa !== "held") || (res.need === "DPDP" && hqIndia && cd.dpdp !== "held"));
  if (valid) {
    return {
      status: "pass",
      rule: `Holds SOC 2 + ISO 27001, sourced new need: ${res.need}`,
      detail: `${res.need} need: "${res.evidence}" — source: ${src.label}.`,
      pitch: `${res.need} compliance (they already hold SOC 2 and ISO 27001 — do NOT pitch those)`,
      new_need: res.need as G3["new_need"],
      source: src.label,
    };
  }
  const why = res.need === "none" || !src ? "no source states a GDPR/HIPAA/DPDP need"
    : src.kind === "summary" || !isVerbatim(res.evidence, src.text) ? `${res.need} proposed, but its quote isn't exact text from a fetched page — dropped`
    : `${res.need} proposed but not valid (already held, or HQ not India for DPDP)`;
  return {
    status: "fail", rule: "Holds SOC 2 + ISO 27001, no sourced new need", detail: `${state}; ${why}.`, pitch: "",
    // The DPDP clause needs a sourced India HQ; if HQ is unknown, a lookup could still change this.
    needs_hq: cd.dpdp !== "held" && String(data.hq_country).toLowerCase() === U,
  };
}

// ---------- Certification lookup: web search + every company domain ----------
/** Registered name of a host: "go.aerchain.io" → "aerchain", "foo.co.in" → "foo" (subdomains belong to the company). */
const ownRoot = (domain: string) => {
  const parts = domain.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (parts.length <= 1) return parts[0] ?? "";
  const twoPartTld = parts.length >= 3 && parts[parts.length - 1].length === 2 && /^(co|com|net|org|gov|ac|edu)$/.test(parts[parts.length - 2]);
  return parts[parts.length - (twoPartTld ? 3 : 2)];
};
const hostOf = (u: string) => { try { return new URL(u.startsWith("http") ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
const alnum = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const PARKED = /domain (is )?for sale|buy this domain|this domain (is|may be) (parked|available)|parked free|domain has expired/i;

/** Fetch a page via Jina (default 20s). Returns null for 404/5xx/error pages, bot walls, parked domains, or (when roots
 *  are given) a redirect to an unrelated site. The page title is kept in the text (it is page content). */
async function fetchCompanyPage(url: string, allowedRoots: string[] | null, timeoutMs = 20_000): Promise<{ url: string; host: string; title: string; text: string } | null> {
  try {
    const res = await fetch("https://r.jina.ai/" + url, { headers: { "X-Timeout": String(Math.round(timeoutMs / 1000) - 3), Accept: "text/plain" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const raw = await res.text();
    const finalUrl = raw.match(/^Final URL:\s*(\S+)/m)?.[1] ?? raw.match(/^URL Source:\s*(\S+)/m)?.[1] ?? url;
    const host = hostOf(finalUrl);
    const title = raw.match(/^Title:(.*)$/m)?.[1]?.trim() ?? "";
    if (/vertexaisearch\.cloud\.google\.com/.test(host)) return null; // search redirect didn't resolve
    if (allowedRoots && !allowedRoots.includes(ownRoot(host))) return null;
    if (/Warning: Target URL returned error \d{3}/i.test(raw.slice(0, 800)) || /\b(40\d|5\d\d)\b|not found|just a moment|access denied|unknown error|bad gateway/i.test(title)) return null;
    const body = raw.replace(/^(Title|URL Source|Final URL|Published Time|Warning):.*$/gm, "");
    const text = body.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\n{3,}/g, "\n\n");
    if (text.trim().length < 200 || PARKED.test(text.slice(0, 4000))) return null;
    return { url: finalUrl, host, title, text: `${title ? `Page title: ${title}\n` : ""}${text.slice(0, 20000)}` };
  } catch {
    return null;
  }
}

/** The company's own domains: the input domain, where it redirects, and .com/.ai/.io/.in variants that are clearly the same company. */
async function companyDomains(name: string, domain: string, scrapedHosts: string[]) {
  const root = ownRoot(domain);
  const nameKey = alnum(name);
  const found = new Map<string, string>(); // host -> how we know
  found.set(hostOf(domain), "input domain");
  for (const h of scrapedHosts) if (h && !found.has(h)) found.set(h, "website redirects here");
  const variants = [".com", ".ai", ".io", ".in"].map((t) => root + t).filter((h) => !found.has(h));
  const probed = await Promise.all(variants.map(async (h) => {
    const pg = await fetchCompanyPage(`https://${h}`, [root], 15_000);
    // Same company only if its homepage names the company (e.g. "Data Sutram" on datasutram.ai).
    return pg && nameKey.length >= 4 && alnum(pg.text.slice(0, 3000)).includes(nameKey) ? { h: pg.host, pg } : null;
  }));
  for (const x of probed) if (x && !found.has(x.h)) found.set(x.h, "same name on homepage");
  return { hosts: [...found.entries()].map(([h, why]) => ({ host: h, why })), probedPages: probed.filter(Boolean).map((x) => x!.pg) };
}

/** Certification badges are often images: read alt/title text straight from the raw HTML (Jina drops it). */
async function badgeText(host: string): Promise<{ url: string; text: string } | null> {
  try {
    const res = await fetch(`https://${host}/`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; SprintoOutreachBot/1.0)" }, redirect: "follow", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 2_000_000);
    const finalHost = hostOf(res.url);
    const re = /(?:alt|title|aria-label)="([^"]{2,120})"/gi;
    const hits = new Set<string>();
    for (let m; (m = re.exec(html)); ) if (/soc|iso|aicpa|gdpr|hipaa|dpdp|pci|certif|complian/i.test(m[1])) hits.add(m[1].trim());
    return hits.size ? { url: `https://${finalHost} (badges in page HTML)`, text: [...hits].map((h) => `Badge on ${finalHost}: ${h}`).join("\n") } : null;
  } catch {
    return null;
  }
}

/**
 * Certification lookup (must finish inside the 60s lookup cap):
 *   in parallel: (a) web search → open the pages it cites, (b) the company's domains → trust/security pages + badges;
 *   then one extraction pass. Every claim needs an EXACT quote from a fetched page (the search answer itself is a
 *   model summary, so it is never used as evidence — only to find pages).
 */
export async function findCertifications(name: string, domain: string, sitePages: { path: string; ok: boolean; text: string; finalHost?: string }[]) {
  const primary = hostOf(domain);
  const [web, own] = await Promise.all([
    (async () => {
      const g = await geminiGrounded(
        `What security and compliance certifications or attestations does the company ${name} (website ${domain}) hold — e.g. SOC 2 (Type I/II), ISO 27001, ISO 27701, HIPAA, GDPR, PCI DSS, India's DPDP Act? Also say if any are stated as "in progress" or not yet obtained. Only statements about this specific company. If no source states its certifications, answer exactly "not found".`,
      ).catch(() => null);
      if (!g) return { queries: [] as string[], cited: [] as string[], pages: [] as { url: string; host: string; title: string; text: string }[] };
      const cited = g.sources.map((s) => s.split(" — ")[1] ?? s).filter((u) => /^https?:\/\//.test(u)).slice(0, 5);
      const pages = (await Promise.all(cited.map((u) => fetchCompanyPage(u, null, 20_000)))).filter(Boolean) as { url: string; host: string; title: string; text: string }[];
      return { queries: g.queries, cited: g.sources, pages };
    })(),
    (async () => {
      const { hosts, probedPages } = await companyDomains(name, domain, sitePages.map((p) => p.finalHost ?? ""));
      const roots = [...new Set(hosts.map((h) => ownRoot(h.host)))];
      const extraUrls = [
        `https://trust.${primary}`, `https://${primary}/compliance`, `https://${primary}/privacy-policy`,
        ...hosts.filter((h) => h.host !== primary).flatMap((h) => [`https://${h.host}/security`, `https://${h.host}/trust`]),
      ];
      const [fetched, badges] = await Promise.all([
        Promise.all(extraUrls.map((u) => fetchCompanyPage(u, roots, 15_000))).then((r) => r.filter(Boolean) as { url: string; text: string }[]),
        Promise.all(hosts.map((h) => badgeText(h.host))).then((r) => r.filter(Boolean) as { url: string; text: string }[]),
      ]);
      return { hosts, roots, pages: [...badges, ...probedPages.map((p) => ({ url: p.url, text: p.text })), ...fetched] };
    })(),
  ]);

  // Pages the search cited on the company's own domains (e.g. go.aerchain.io) are own-site pages.
  const hosts = [...own.hosts];
  for (const p of web.pages) if (own.roots.includes(ownRoot(p.host)) && !hosts.some((h) => h.host === p.host)) hosts.push({ host: p.host, why: "cited by web search" });
  const isOwn = (url: string) => own.roots.includes(ownRoot(hostOf(url.split(" ")[0])));
  const pages = [
    ...own.pages,
    ...web.pages.map((p) => ({ url: p.url, text: p.text })),
    ...sitePages.filter((p) => p.ok).map((p) => ({ url: `https://${p.finalHost ?? primary}${p.path === "/" ? "" : p.path}`, text: p.text })),
  ].filter((p, i, a) => a.findIndex((x) => x.url === p.url) === i).slice(0, 14);
  const empty: CertDetail = { soc2: "unknown", iso: "unknown", gdpr: "unknown", hipaa: "unknown", dpdp: "unknown", held: [], in_progress: [], conflict: null, domains: hosts.map((h) => `${h.host} (${h.why})`), sources: [], note: "", looked_up: true };
  if (!pages.length) return { detail: { ...empty, note: "No pages could be read (own domains or search results) → unknown." }, queries: web.queries, pagesRead: 0 };

  const res = await geminiJSON<{ claims: { cert: string; status: "holds" | "in_progress" | "does_not_hold"; quote: string; page_index: number; source_type: string }[]; complete_list_page_index: number }>(
    `Find statements about which security/compliance certifications ${name} itself holds, is working towards, or does not hold, in these fetched pages.
Rules:
- Only the company's OWN compliance. Not laws merely mentioned, not a customer's or partner's compliance, not "we help clients comply with X".
- A certification badge on the company's own site ("Badge on <domain>: ISO 27001") counts as "holds".
- status: "holds", "in_progress" (e.g. "SOC 2 audit underway") or "does_not_hold" (explicitly stated).
- quote: copy the exact words from that page, character for character (short). No paraphrase.
- source_type of the page: "own_site" (the company's own domains: ${own.roots.map((r) => r + ".*").join(", ")}), "trust_portal", "press_or_news", "directory_or_vendor" (certification directories, compliance vendors' marketing pages) or "unclear".
- complete_list_page_index: index of an own-site page that presents the company's full list of certifications (a trust center or a compliance/badges section), else -1.
${pages.map((p, i) => `[${i}] ${p.url}\n${p.text.slice(0, 4000)}`).join("\n\n")}`,
    {
      type: "object",
      properties: {
        claims: { type: "array", items: { type: "object", properties: { cert: { type: "string" }, status: { type: "string", enum: ["holds", "in_progress", "does_not_hold"] }, quote: { type: "string" }, page_index: { type: "integer" }, source_type: { type: "string", enum: ["own_site", "trust_portal", "press_or_news", "directory_or_vendor", "unclear"] } }, required: ["cert", "status", "quote", "page_index", "source_type"] } },
        complete_list_page_index: { type: "integer" },
      },
      required: ["claims", "complete_list_page_index"],
    },
    "You extract only what the pages state about the company itself. Quotes are copied exactly.",
    0,
  );
  // Code checks: the quote must be exact text on that fetched page; third-party directories/vendors never count.
  const claims = res.claims.filter((c) =>
    pages[c.page_index] && isVerbatim(c.quote, pages[c.page_index].text) &&
    (isOwn(pages[c.page_index].url) || ["trust_portal", "press_or_news"].includes(c.source_type)));
  const droppedList = res.claims.filter((c) => !claims.includes(c)).map((c) => `"${plain(c.quote).slice(0, 60)}" (${!pages[c.page_index] ? "no such page" : !isVerbatim(c.quote, pages[c.page_index].text) ? "not exact text on " + pages[c.page_index].url : "directory/vendor page"})`);
  const dropped = droppedList.length;
  // Badges are read by code, not the model: a known certification badge counts as held (e.g. "AICPA" → SOC 2).
  pages.forEach((p, i) => {
    if (!p.url.endsWith("(badges in page HTML)")) return;
    for (const line of p.text.split("\n")) {
      const label = line.replace(/^Badge on [^:]+:\s*/, "").trim();
      const canon = canonCert(label);
      if (CERT_CANON.some(([, l]) => l === canon) && !claims.some((c) => c.page_index === i && canonCert(c.cert) === canon))
        claims.push({ cert: canon, status: "holds", quote: label, page_index: i, source_type: "own_site" });
    }
  });
  // Any source that mentions SOC without saying which one is ambiguous about SOC 2.
  const ambiguousSoc = [
    ...claims.filter((c) => /\bsoc\b/i.test(c.cert) && canonCert(c.cert) !== "SOC 2" && !SOC_1_OR_3.test(c.cert)).map((c) => `"${plain(c.cert)}" on ${pages[c.page_index].url}`),
    ...pages.filter((p) => AMBIGUOUS_SOC.test(p.text)).map((p) => `"${(p.text.match(SOC_CONTEXT) ?? [""])[0].trim()}" on ${p.url}`),
  ];

  const d: CertDetail = { ...empty };
  const heldSet = new Set<string>(), notSet = new Set<string>();
  for (const c of claims) (c.status === "holds" ? heldSet : notSet).add(canonCert(c.cert));
  d.in_progress = [...new Set(claims.filter((c) => c.status === "in_progress").map((c) => canonCert(c.cert)))];
  const both = [...heldSet].filter((c) => notSet.has(c));
  if (both.length) d.conflict = `Sources disagree on ${both.join(", ")}: one says held, another says in progress / not held`;
  for (const [k, label] of CERT_CANON) d[k] = heldSet.has(label) ? "held" : notSet.has(label) ? "not_held" : "unknown";
  const li = res.complete_list_page_index;
  const listPage = li >= 0 && pages[li] && isOwn(pages[li].url) ? pages[li] : null;
  if (listPage) for (const k of ["soc2", "iso"] as const) if (d[k] === "unknown") d[k] = "not_held";
  // Ambiguous about SOC 2 → never "not held"; it stays unknown (G3 escalates if it can't decide).
  const socAmbiguityNote = ambiguousSoc.length && d.soc2 === "not_held" ? ` SOC 2 set to unknown (ambiguous SOC mention: ${ambiguousSoc.slice(0, 2).join("; ")}).` : "";
  if (socAmbiguityNote) d.soc2 = "unknown";
  d.held = [...heldSet];
  const cite = (c: (typeof claims)[number]) => `${canonCert(c.cert)} ${c.status.replace("_", " ")}: "${plain(c.quote).slice(0, 80)}" — ${pages[c.page_index].url}`;
  d.sources = [...new Set([...claims.map((c) => pages[c.page_index].url), ...(listPage ? [listPage.url] : [])])];
  d.note = !claims.length && !listPage
    ? `Nothing found anywhere (read ${pages.length} page(s): own domains ${hosts.map((h) => h.host).join(", ")} + ${web.pages.length} page(s) cited by web search) → unknown.${dropped ? ` Dropped ${dropped} claim(s): ${droppedList.join("; ")}.` : ""}`
    : `${claims.map(cite).join("; ")}${listPage ? `${claims.length ? "; " : ""}full certification list on ${listPage.url} (anything not on it counts as not held)` : ""}${dropped ? `; dropped ${dropped} claim(s): ${droppedList.join("; ")}` : ""}.${socAmbiguityNote}`;
  return { detail: d, queries: web.queries, pagesRead: pages.length };
}

// ---------- Recent-funding signal: counts only with a dated (≤12 months) sourced round ----------
async function verifyRecentFunding(company: string, sources: Source[]): Promise<{ counted: boolean; detail: string; signal?: { signal: string; evidence: string } }> {
  if (!sources.length) return { counted: false, detail: "No funding information found." };
  const res = await geminiJSON<{ round: string; date: string; source_index: number }>(
    `Find ${company}'s most recent funding round and its date, ONLY as stated in the sources below. date must be "YYYY-MM-DD" or "YYYY-MM" or "unknown". source_index = the source that states the date, or -1.
${sources.map((s, i) => `[${i}] ${s.label}\n${s.text.slice(0, 2500)}`).join("\n\n")}`,
    { type: "object", properties: { round: { type: "string" }, date: { type: "string" }, source_index: { type: "integer" } }, required: ["round", "date", "source_index"] },
    "You extract only what the sources state.",
    0,
  );
  const src = sources[res.source_index];
  const m = res.date.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (!m || !src) return { counted: false, detail: `Most recent round "${res.round}" has no sourced date (${res.date}) — not counted.` };
  const when = new Date(Date.UTC(+m[1], +m[2] - 1, m[3] ? +m[3] : 1));
  const cutoff = new Date();
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 12);
  if (when < cutoff) return { counted: false, detail: `${res.round} dated ${res.date} is older than 12 months — not counted.` };
  return {
    counted: true,
    detail: `${res.round} dated ${res.date} (within 12 months), source: ${src.label}.`,
    signal: { signal: "Recent funding", evidence: `${res.round}, ${res.date} — source: ${src.label}` },
  };
}

// ---------- helpers ----------
export class TimeoutError extends Error {}
export class CancelledError extends Error {}
/** Reject after `ms` (the underlying call is abandoned; its result is ignored). */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new TimeoutError(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms); })]).finally(() => clearTimeout(t));
}
export const LOOKUP_TIMEOUT_MS = 60_000;

/** A run's cancel token: once the run hits its time limit, every later write from it throws instead of landing. */
export type RunCtx = { cancelled: boolean };
function writer(ctx: RunCtx) {
  const guard = () => { if (ctx.cancelled) throw new CancelledError("run stopped (time limit)"); };
  return {
    log: async (id: string, step: number, decision: string, reason: string) => { guard(); await logDecision(id, step, decision, reason); },
    upd: async (id: string, patch: Record<string, unknown>) => { guard(); await updateCompany(id, patch); },
    step: async (id: string, step: number) => { guard(); await updateCompany(id, { current_step: step, status: "running" }); },
    guard,
  };
}

function pagesToText(pages: { path: string; ok: boolean; text: string }[]) {
  return pages.filter((p) => p.ok).map((p) => `=== PAGE ${p.path} ===\n${p.text}`).join("\n\n");
}

function unknownDeciding(d: Extracted) {
  return DECIDING.filter((f) => !d[f] || String(d[f]).toLowerCase() === U);
}

// ---------- the pipeline ----------
// Time budgets keep each phase inside one serverless call (Vercel limit 300s; lease 290s).
const PHASE1_LOOKUP_DEADLINE_MS = Number(process.env.PHASE1_LOOKUP_DEADLINE_MS ?? 140_000); // no new lookup starts after this (a lookup takes ≤ ~90s)
const PHASE2_DRAFT_DEADLINE_MS = Number(process.env.PHASE2_DRAFT_DEADLINE_MS ?? 190_000); // no new draft attempt after this

/** Local/dev convenience: both phases back to back. */
export async function runPipeline(companyId: string): Promise<void> {
  if ((await runPhase1(companyId)) === "phase2") await runPhase2(companyId);
}

async function markError(companyId: string, e: unknown) {
  if (e instanceof CancelledError) return; // the time-limit handler already recorded the outcome
  const msg = (e as Error)?.message ?? String(e);
  await updateCompany(companyId, { status: "error", error: msg });
  const c = await getCompany(companyId);
  await logDecision(companyId, Math.min(7, Math.max(1, c?.current_step ?? 1)), "Error", msg);
}

/** Phase 1 = steps 1–4 (scrape, extract, qualify, find PoC). Returns "phase2" when an email should be drafted. */
export async function runPhase1(companyId: string, ctx: RunCtx = { cancelled: false }): Promise<"phase2" | "done"> {
  const W = writer(ctx);
  const row = await getCompany(companyId);
  if (!row) throw new Error("company not found");
  const domain: string = row.domain;
  const started = Date.now();

  try {
    // Every phase-1 run starts with a clean log (re-runs and retries never show old entries).
    await clearLog(companyId);
    if (row.attempts > 1) {
      await W.upd(companyId, { lookups: [], lookups_used: 0, reasons: [], signals: [], checks: [], extracted_data: null, scrape_meta: null, g3: null, error: null });
      await W.log(companyId, 1, "Retrying", "The previous attempt was cut off before finishing (time limit or restart), so steps 1–4 are starting again from scratch.");
    }
    // STEP 1 — Scrape
    await W.step(companyId, 1);
    const pages = await scrapeDomain(domain);
    const scrape_meta = { pages: pages.map(({ path, ok, chars, note }) => ({ path, ok, chars, note })) };
    const okPaths = pages.filter((p) => p.ok).map((p) => p.path);
    await W.upd(companyId, { scrape_meta });
    await W.log(companyId, 1, okPaths.length ? `Scraped ${okPaths.length}/${pages.length} pages` : "No pages scraped",
      `Fetched: ${okPaths.join(", ") || "none"}. Missing/failed: ${pages.filter((p) => !p.ok).map((p) => `${p.path} (${p.note})`).join(", ") || "none"}.`);

    // STEP 2 — Extract
    await W.step(companyId, 2);
    const siteText = pagesToText(pages);
    let data: Extracted;
    if (!siteText) {
      data = Object.fromEntries(Object.keys(EXTRACT_FIELDS).map((k) => [k, U])) as unknown as Extracted;
      data.evidence = [];
    } else {
      data = await geminiJSON<Extracted>(
        `Extract facts about the company at ${domain} from its website pages below. Use ONLY what the text supports. If a field isn't supported by the text, output exactly "unknown". Do not guess headcount or funding from vibes. For HQ, read the footer, registered office address and the contact page. For certifications, list only what the company states it holds.\n\n${siteText}`,
        EXTRACT_SCHEMA,
        "You are a precise B2B research analyst. Never invent facts.",
      );
    }
    // Evidence quotes must be exact text from a fetched page; drop model paraphrases.
    const allText = pages.filter((p) => p.ok).map((p) => p.text).join("\n");
    const ev = data.evidence ?? [];
    data.evidence = ev.filter((e) => isVerbatim(e.quote, pages.find((p) => p.ok && (p.path === e.page || `/${e.page}`.endsWith(p.path)))?.text ?? allText));
    const droppedEv = ev.length - data.evidence.length;
    const name = data.company_name && data.company_name !== U ? data.company_name : domain;
    data.certifications_detail = certDetailFromExtraction(data.certifications_listed);
    await W.upd(companyId, { extracted_data: data, name });
    const unk = Object.entries(data).filter(([k, v]) => k !== "evidence" && v === U).map(([k]) => k);
    await W.log(companyId, 2, `Extracted ${Object.keys(EXTRACT_FIELDS).length - 1 - unk.length} fields`, `${unk.length ? `Unknown after site read: ${unk.join(", ")}.` : "All fields found on site."}${droppedEv ? ` Dropped ${droppedEv} evidence quote(s) that weren't exact text on the page.` : ""}`);

    // STEP 3 — Qualify (agent loop, max 3 grounded lookups)
    await W.step(companyId, 3);
    const lookups: Company["lookups"] = [];
    let q: QualifyOut | null = null;
    // Sources for sourced decisions (G3 new need, funding date): site pages + grounded search answers.
    const siteSources: Source[] = pages.filter((p) => p.ok).map((p) => ({ label: `${domain}${p.path === "/" ? "" : p.path} (website)`, text: p.text, kind: "page" as const }));
    const webSources: (Source & { field: string })[] = [];
    let g3: G3 | null = null;
    let g3Key = "";
    let budgetUsed = 0; // every lookup counts toward the 3-lookup budget (no extra lookups)
    const gate = async () => {
      const key = JSON.stringify([data.certifications_detail, data.hq_country, data.markets, data.expansion_signals, data.customer_types, webSources.length]);
      if (!g3 || key !== g3Key) {
        g3 = await certificationGate(name, data, data.certifications_detail!, [...siteSources, ...webSources]);
        g3Key = key;
      }
      return g3;
    };

    // Every lookup: counts toward the 3, max 60s. A timeout or failure is logged and leaves the field unknown.
    const doLookup = async (field: string, query: string) => {
      budgetUsed++;
      const n = lookups.length + 1;
      const before = (data as Record<string, unknown>)[field];
      try {
        if (field === "certifications_listed") {
          // Web search + every company domain. Nothing found stays unknown (never "holds none").
          const found = await withTimeout(findCertifications(name, domain, pages), LOOKUP_TIMEOUT_MS, "certification lookup");
          W.guard();
          const cd = found.detail;
          data.certifications_detail = cd;
          data.certifications_listed = cd.held.length ? cd.held.join(", ") : cd.soc2 === "not_held" || cd.iso === "not_held" ? "none held (sourced)" : U;
          if (cd.in_progress.length) data.compliance_in_progress = cd.in_progress.join(", ") + " in progress";
          const entry = {
            n, field,
            missing: `${field} was "${before ?? U}"`,
            query: `web search + company domains (${cd.domains.join(", ")})${found.queries.length ? `  [searched: ${found.queries.join(" | ")}]` : ""}`,
            found: `SOC 2: ${cd.soc2}, ISO 27001: ${cd.iso}${cd.conflict ? `. CONFLICT: ${cd.conflict}` : ""}. ${cd.note}`,
            sources: cd.sources,
          };
          lookups.push(entry);
          await W.upd(companyId, { lookups, lookups_used: budgetUsed, extracted_data: data });
          await W.log(companyId, 3, `Lookup ${n}: certifications (web + company domains)`, `Missing: ${entry.missing}. Found: ${entry.found}`);
          return;
        }
        const r = await withTimeout((async () => {
          const g = await geminiGrounded(`${query}\nCompany: ${name}, website ${domain}. Answer concisely with specific facts and dates. If you cannot find it, say "not found".`);
          const parsed = await geminiJSON<{ value: string; confidence: string }>(
            `From this search answer, extract the value for field "${field}" for ${name} (${domain}). Field meaning: ${JSON.stringify((EXTRACT_FIELDS as Record<string, { description?: string }>)[field]?.description ?? field)}. If the answer doesn't clearly establish it for THIS company, return "unknown".\n\nSearch answer:\n${g.text}`,
            { type: "object", properties: { value: { type: "string" }, confidence: { type: "string", enum: ["high", "medium", "low"] } }, required: ["value", "confidence"] },
          );
          return { g, parsed };
        })(), LOOKUP_TIMEOUT_MS, `lookup ${field}`);
        W.guard();
        const { g, parsed } = r;
        // A search answer is a model summary: usable as a lead/value, never as a quote (kind: "summary").
        webSources.push({ field, kind: "summary", label: `web search "${query}"${g.sources.length ? ` → ${g.sources.slice(0, 2).join(" ; ")}` : ""}`, text: g.text });
        if (field in data) (data as Record<string, unknown>)[field] = parsed.value || U;
        const entry = {
          n, field,
          missing: `${field} was "${before ?? U}"`,
          query: g.queries.length ? `${query}  [searched: ${g.queries.join(" | ")}]` : query,
          found: parsed.value === U ? "Nothing conclusive found → still unknown" : `${parsed.value} (${parsed.confidence} confidence)`,
          sources: g.sources,
        };
        lookups.push(entry);
        await W.upd(companyId, { lookups, lookups_used: budgetUsed, extracted_data: data });
        await W.log(companyId, 3, `Lookup ${n}: ${field}`, `Missing: ${entry.missing}. Searched: ${query}. Found: ${entry.found}.`);
      } catch (e) {
        if (e instanceof CancelledError) throw e;
        const timedOut = e instanceof TimeoutError;
        const what = timedOut ? `timed out (no answer within ${LOOKUP_TIMEOUT_MS / 1000}s)` : `failed: ${(e as Error).message.slice(0, 160)}`;
        lookups.push({ n, field, missing: `${field} was "${before ?? U}"`, query, found: `Lookup ${what} → still unknown`, sources: [] });
        await W.upd(companyId, { lookups, lookups_used: budgetUsed });
        await W.log(companyId, 3, `Lookup ${n}: ${field} — ${timedOut ? "timed out" : "failed"}`, `Counts toward the 3-lookup budget. ${what}; ${field} stays unknown.`);
      }
    };

    // What to look up next: G3's needs first (certifications, then HQ for the DPDP clause), then the deciding fields in a fixed order.
    const nextUnknowns = (gNow: G3) => {
      const looked = (f: string) => lookups.some((l) => l.field === f);
      const g3Needs: string[] = [];
      if (gNow.status === "unknown" && !gNow.rule.includes("conflict") && !looked("certifications_listed")) g3Needs.push("certifications_listed");
      if (gNow.status === "fail" && gNow.needs_hq && !looked("hq_country")) g3Needs.push("hq_country");
      return [...g3Needs, ...unknownDeciding(data).filter((f) => !looked(f))];
    };

    for (let turn = 0; turn < 8; turn++) {
      // Out of time → no more lookups; the agent must decide with what it has (keeps phase 1 under the function limit).
      const outOfTime = Date.now() - started > PHASE1_LOOKUP_DEADLINE_MS;
      const remaining = outOfTime ? 0 : 3 - budgetUsed;
      // A field already looked up once stays unknown if the search found nothing; don't spend lookups repeating it.
      const gNow = await gate();
      const unknowns = nextUnknowns(gNow);
      // G3's own lookups (certifications; HQ for the DPDP clause) run before the agent decides — inside the budget.
      if (remaining > 0 && (unknowns[0] === "certifications_listed" || (unknowns[0] === "hq_country" && gNow.status === "fail"))) {
        const f = unknowns[0];
        await W.log(companyId, 3, `G3 needs ${f === "hq_country" ? "HQ" : "certifications"}`, f === "hq_country"
          ? "Holds SOC 2 + ISO 27001 with no DPDP stated and HQ unknown; the DPDP clause needs a sourced India HQ. Looking it up (counts toward the 3)."
          : "G3 can't be decided from the website alone. Looking up certifications on the web and the company's other domains (counts toward the 3).");
        await doLookup(f, f === "hq_country" ? `Where is ${name} (${domain}) headquartered? Give the city and country and the source.` : `${name} certifications`);
        continue;
      }
      q = await geminiJSON<QualifyOut>(
        `${ICP}

G3 certification gate (decided by code, authoritative): ${gNow.status.toUpperCase()} — ${gNow.rule}. ${gNow.detail}${unknowns.includes("certifications_listed") ? " (certifications not looked up yet; that lookup may change G3)" : ""}

Company: ${domain}
Current data (JSON): ${JSON.stringify({ ...data, evidence: undefined })}
Deciding fields still "unknown": ${unknowns.join(", ") || "none"}
Lookups used: ${budgetUsed}/3. Previous lookups: ${JSON.stringify(lookups.map((l) => ({ field: l.field, found: l.found })))}

Instructions:
- Only a HARD disqualifier allows rejecting before the unknowns are looked up: clearly not SaaS, already a Sprinto customer, or G3 = FAIL. Then action="decide", verdict="rejected", reject_type="hard".
- Funding stage, headcount, or buyer type outside the band are SOFT: other strong evidence can still make it a fit, so look up the remaining unknowns before rejecting on them (reject_type="soft").
- Else if any deciding field is unknown AND lookups remain (${remaining} left), action="lookup": pick ONE unknown field (most decision-relevant first) and write a precise web search question about ${domain}. Set verdict="none".
- Else action="decide": verdict qualified / rejected / escalated. Use "escalated" only when the evidence is genuinely too thin or contradictory to decide after lookups.
- Always return checks for each ICP criterion (1–6) with status and a one-line detail citing the data, plain-language reasons for the verdict, and every ready-now signal you see (with evidence).
${remaining <= 0 ? "NO LOOKUPS REMAIN — you must decide now." : ""}`,
        QUALIFY_SCHEMA,
        "You are Sprinto's ICP qualification agent. You only use facts in the provided data. You never decide on geography.",
        0,
      );

      if (q.action === "lookup" && remaining > 0 && (q.lookup_field || unknowns.length)) {
        // Fixed research order (see DECIDING) so the same company always gets the same facts looked up.
        // The agent decides WHETHER to look something up; code decides WHICH field comes next.
        const field = unknowns[0] ?? q.lookup_field!;
        const query = q.lookup_field === field && q.lookup_query ? q.lookup_query : `${field.replace(/_/g, " ")} of ${name} (${domain})`;
        await doLookup(field, query);
        continue;
      }

      // Guard: an early reject is only allowed for a hard disqualifier. A soft reject (funding/headcount/buyer type)
      // while deciding fields are still unknown is overridden: code runs the next lookup itself, then the agent re-decides.
      if (q.verdict === "rejected" && q.reject_type !== "hard" && unknowns.length && remaining > 0) {
        const field = unknowns[0];
        await W.log(companyId, 3, "Guard: early soft reject overridden",
          `Agent wanted to reject on a soft criterion ("${q.reasons[0] ?? ""}") while ${unknowns.join(", ")} were still unknown. Soft criteria can be outweighed by other evidence, so looking up ${field} before deciding.`);
        await doLookup(field, `${field.replace(/_/g, " ")} of ${name} (${domain})`);
        continue;
      }
      if (q.verdict === "none") continue; // model asked for a lookup we can't do → loop forces decision
      break;
    }
    if (!q || q.verdict === "none") {
      q = { action: "decide", verdict: "escalated", checks: q?.checks ?? [], reasons: ["Agent could not reach a decision within the lookup budget."], signals: q?.signals ?? [] };
    }

    // G3 is enforced by code: it replaces the agent's own certification check and a FAIL always rejects.
    const g3Final = await gate();
    q.checks = [
      ...q.checks.filter((c) => !/^\s*5\b|certif|compliance gap|lacks a cert/i.test(c.criterion)),
      { criterion: "5. Certification gate (G3)", status: g3Final.status, detail: `${g3Final.rule}. ${g3Final.detail}` },
    ];
    await W.log(companyId, 3, `G3 certification gate: ${g3Final.status.toUpperCase()}`, `${g3Final.rule}. ${g3Final.detail}`);
    if (g3Final.status === "fail" && q.verdict !== "rejected") {
      q.reasons = [`Rejected by G3: ${g3Final.rule}. ${g3Final.detail}`, ...q.reasons.map((r) => `(Agent had said: ${r})`)];
      q.verdict = "rejected";
    } else if (g3Final.status === "fail") {
      q.reasons = [`G3: ${g3Final.rule}. ${g3Final.detail}`, ...q.reasons];
    }
    // G3 unknown (sources conflict or nothing found anywhere) → never qualify on a guess.
    if (g3Final.status === "unknown" && q.verdict === "qualified") {
      q.verdict = "escalated";
      q.reasons = [`Escalated by G3: ${g3Final.rule}. ${g3Final.detail}`, ...q.reasons.map((r) => `(Agent had said: ${r})`)];
      await W.log(companyId, 3, "G3 unknown → escalated", `${g3Final.rule}. ${g3Final.detail}`);
    }

    // "Recent funding" counts only with a sourced funding date within 12 months.
    const fundingSources = [
      ...webSources.filter((s) => /fund/i.test(s.field)),
      ...(data.recent_funding && data.recent_funding !== U ? siteSources : []),
    ];
    const funding = await verifyRecentFunding(name, fundingSources);
    q.signals = q.signals.filter((s) => !/fund|raise|series [a-e]\b|round|investment|investor/i.test(`${s.signal} ${s.evidence}`));
    if (funding.signal) q.signals.unshift(funding.signal);
    await W.log(companyId, 3, funding.counted ? "Signal: recent funding counted" : "Signal: recent funding not counted", funding.detail);

    await W.upd(companyId, { verdict: q.verdict, reasons: q.reasons, signals: q.signals, checks: q.checks, lookups, lookups_used: budgetUsed });
    await W.log(companyId, 3, `Verdict: ${q.verdict}`, q.reasons.join(" "));

    if (q.verdict !== "qualified") {
      await W.upd(companyId, { status: "done", sent_status: "not_applicable" });
      return "done";
    }

    // STEP 4 — Find PoC
    await W.step(companyId, 4);
    let hunter;
    try {
      hunter = await hunterDomainSearch(domain);
    } catch (e) {
      await W.upd(companyId, { verdict: "escalated", reasons: [...q.reasons, `Escalated: Hunter lookup failed (${(e as Error).message}).`], status: "done", sent_status: "not_applicable" });
      await W.log(companyId, 4, "Escalated: no PoC", `Hunter failed: ${(e as Error).message}`);
      return "done";
    }
    const emails = hunter.resp.data?.emails ?? [];
    const employees = parseEmployees(data.employee_count_estimate);
    const pick = pickPoc(emails, employees);
    if (!pick.poc) {
      await W.upd(companyId, { verdict: "escalated", reasons: [...q.reasons, `Escalated: ${pick.why}`], poc: { skipped: pick.skipped, reason: pick.why }, status: "done", sent_status: "not_applicable" });
      await W.log(companyId, 4, "Escalated: no suitable person", pick.why + (hunter.cached ? " (Hunter cache)" : " (fresh Hunter call)"));
      return "done";
    }
    const poc = { ...pick.poc, hunter_cached: hunter.cached };
    await W.upd(companyId, { poc });
    await W.log(companyId, 4, `PoC: ${poc.name}, ${poc.title}`, `${poc.reason} Skipped ${poc.skipped.length}: ${poc.skipped.map((s) => `${s.name} (${s.reason})`).join("; ") || "none"}. ${hunter.cached ? "Hunter result from cache." : "Fresh Hunter call, now cached."}`);

    await W.upd(companyId, { g3: g3Final });
    return "phase2";
  } catch (e) {
    await markError(companyId, e);
    return "done";
  }
}

/** Phase 2 = steps 5–7 (pain points, draft + check, send). Reads everything it needs from the row saved by phase 1. */
export async function runPhase2(companyId: string, ctx: RunCtx = { cancelled: false }): Promise<void> {
  const W = writer(ctx);
  const row = await getCompany(companyId);
  if (!row) throw new Error("company not found");
  const started = Date.now();
  try {
    if (!row.poc?.email || !row.extracted_data || !row.g3) throw new Error("phase 1 data missing (PoC, facts or G3); re-run this domain");
    if (row.sent_status === "sent") return; // never send twice, even if this phase is retried after the send
    if (row.attempts > 1) {
      await clearLog(companyId, 5);
      await W.log(companyId, 5, "Retrying", "The previous attempt was cut off before finishing, so steps 5–7 are starting again.");
    }
    const data = row.extracted_data as unknown as Extracted;
    const name = row.name ?? row.domain;
    const poc = row.poc as Poc;
    const g3Final = row.g3 as unknown as G3;
    const q = { signals: row.signals ?? [], reasons: row.reasons ?? [] };

    // STEP 5 — Pain points
    await W.step(companyId, 5);
    const facts = JSON.stringify({ ...data, evidence: data.evidence?.slice(0, 8) });
    const pains = await geminiJSON<{ pain_points: { title: string; detail: string; grounded_in: string }[] }>(
      `Company facts (only source of truth): ${facts}
ICP signals found: ${JSON.stringify(q.signals)}
Person: ${poc.name}, ${poc.title} (${poc.role_bucket}).
Give the 2 most likely compliance/security-trust pains for THIS person at THIS company. Each must be grounded in a specific fact above (quote which in grounded_in). No generic filler.`,
      { type: "object", properties: { pain_points: { type: "array", minItems: 2, maxItems: 2, items: { type: "object", properties: { title: { type: "string" }, detail: { type: "string" }, grounded_in: { type: "string" } }, required: ["title", "detail", "grounded_in"] } } }, required: ["pain_points"] },
    );
    const pain_points = pains.pain_points.slice(0, 2);
    await W.upd(companyId, { pain_points });
    await W.log(companyId, 5, "2 pain points identified", pain_points.map((p) => `${p.title} — grounded in: ${p.grounded_in}`).join(" | "));

    // STEP 6 — Draft
    await W.step(companyId, 6);
    const angle = chooseAngle(data);
    // Absence-type signals ("no trust page", "no certifications") are never hooks; keep only positive facts for the draft.
    const hookSignals = q.signals.filter((x) => !/\b(no|none|not|without|lack|missing|absen)/i.test(`${x.signal}`));
    const pitch = { focus: g3Final.pitch, reason: `${g3Final.rule}`, held: [certFlags(data.certifications_listed).soc2 && "SOC 2", certFlags(data.certifications_listed).iso && "ISO 27001"].filter(Boolean) as string[] };
    let draft: Draft | null = null;
    let feedback = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1 && Date.now() - started > PHASE2_DRAFT_DEADLINE_MS) {
        await W.log(companyId, 6, "Out of time for another draft", `Stopped after ${attempt - 1} draft(s) to stay inside the function time limit.`);
        break;
      }
      const d = await draftEmail(name, poc, data, hookSignals, pain_points, angle.instruction, pitch, feedback);
      const problems = await checkDraft(d, pitch);
      if (!problems.length) {
        draft = d;
        break;
      }
      feedback = `Your previous draft was REJECTED for: ${problems.join(" | ")}. Fix all of these.`;
      await W.log(companyId, 6, `Draft ${attempt} rejected by check`, problems.join(" | "));
    }
    if (!draft) {
      await W.upd(companyId, { verdict: "escalated", reasons: [...q.reasons, "Escalated: no draft passed the approved-claims / subject check (up to 3 tries), so nothing was sent."], status: "done", sent_status: "not_applicable" });
      await W.log(companyId, 6, "Escalated: no draft passed the check", "Not sent. See rejected drafts above.");
      return;
    }
    const email = { subject: draft.subject, body: draft.body, angle: angle.label, hook_signal: draft.hook_signal, hook_reason: draft.hook_reason };
    await W.upd(companyId, { email, sent_status: "pending" });
    await W.log(companyId, 6, `Drafted (${wordCount(draft.body)} words, angle: ${email.angle})`, `Pitch: ${pitch.focus}. Angle basis: ${angle.basis}. Hook: ${draft.hook_signal}. Why: ${draft.hook_reason}. Passed approved-claims and subject checks.`);

    // STEP 7 — Send (ALWAYS to MY_EMAIL; see mailer.ts)
    await W.step(companyId, 7);
    const header = `Intended for: ${poc.name}, ${poc.title}, ${name}\n(${poc.email} — NOT sent to prospect; test copy to self)\n${"-".repeat(40)}\n\n`;
    W.guard(); // never send after the run hit its time limit
    const sent = await sendToMe(email.subject, header + email.body);
    await W.upd(companyId, { sent_status: sent.ok ? "sent" : "send_failed", sent_at: sent.ok ? new Date().toISOString() : null, status: "done", error: sent.ok ? null : `send: ${sent.error}` });
    await W.log(companyId, 7, sent.ok ? `Sent to MY_EMAIL via ${sent.via}` : "send_failed", sent.ok ? `Delivered via ${sent.via} on attempt ${sent.attempts}.` : `${sent.via} failed after ${sent.attempts} attempts: ${sent.error}`);
  } catch (e) {
    await markError(companyId, e);
  }
}

function wordCount(s: string) {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

type Draft = { subject: string; body: string; hook_signal: string; hook_reason: string };
type Pitch = { focus: string; reason: string; held: string[] };

/** Angle rules: India-only markets (or India-HQ not selling abroad) → DPDP + vendor audits; India-HQ abroad → peer proof + DPDP; US/EU (and anything else) → speed & cost. */
export function chooseAngle(data: Extracted): { label: string; instruction: string; basis: string } {
  const hq = String(data.hq_country);
  const where = `${data.markets} ${data.expansion_signals}`;
  const abroad = /\b(us|usa|u\.s\.|united states|america|europe|eu|uk|united kingdom|global|international|worldwide|middle east|uae|gcc|apac|asia[- ]pacific|singapore|australia|countries)\b/i.test(where);
  const basis = `hq_country="${hq}", markets="${data.markets}", expansion="${data.expansion_signals}"`;
  // Markets India only → India-only angle, even when HQ is unknown.
  const indiaOnlyMarkets = /india/i.test(String(data.markets)) && !abroad;
  if (indiaOnlyMarkets || (/india/i.test(hq) && !abroad))
    return { label: "India domestic (DPDP + vendor audits)", basis, instruction: "India-HQ selling in India: talk about DPDP Act readiness and passing the vendor security audits that banks and large enterprises run on their suppliers." };
  if (/india/i.test(hq))
    return { label: "India → abroad (peer proof + DPDP)", basis, instruction: "India-HQ selling abroad: use peer proof — the ONLY allowed proof is the phrase \"trusted by 4,000+ companies\" (never name companies) — and mention DPDP only where relevant." };
  return {
    label: "Speed & cost",
    basis,
    instruction: "Speed and cost: describe the time/cost burden as THEIR current problem (a fact about them, not a promise). The only speed statement about Sprinto allowed is the exact phrase \"SOC 2 ready in weeks, not months\". Never promise savings, no-hire, or ease.",
  };
}

export async function draftEmail(
  company: string,
  poc: { first_name: string; title: string },
  data: Extracted,
  signals: Company["signals"],
  pains: { title: string; detail: string }[],
  angle: string,
  pitch: Pitch,
  feedback = "",
) {
  return geminiJSON<Draft>(
    `Write a cold email from "Raina, Growth Lead, Sprinto" to ${poc.first_name} (${poc.title}) at ${company}.
WHAT TO PITCH (mandatory): ${pitch.focus}. This is why ${company} qualified: ${pitch.reason}
${pitch.held.length ? `They ALREADY hold ${pitch.held.join(" and ")} — never present these as a gap or as the topic of the email.` : ""}
Rules:
- Under 120 words in the body. Plain text. Address them by first name only.
- Format: greeting line ("Hi <first name>,"), then 2–3 short paragraphs, then the ask, then the sign-off on its own lines ("Raina\\nGrowth Lead, Sprinto"). Separate every block with a blank line.
- Open with a hook tied to ONE specific signal below that supports the pitch (name it in hook_signal; explain why in hook_reason). The hook must be a POSITIVE, sourced fact about them: a customer, a funding round, hiring, an expansion or a launch. Never use an absence as the hook.
- NEVER state the absence of something as a fact about them, anywhere in the subject or body (e.g. "you list no certifications", "no trust page", "without SOC 2", "you don't have", "missing", "lack"). Talk about what their buyers ask for, not what they lack.
- Pains to draw on (only where they support the pitch): ${JSON.stringify(pains)}
- Angle: ${angle}
- One clear ask: a short (15-min) call.
- Facts about ${company}: ONLY from the data/signals below.
- Claims about Sprinto: you may use ONLY these exact phrases, word for word, and nothing else about Sprinto: ${APPROVED_CLAIMS.map((c) => `"${c}"`).join(", ")}. No integration counts, no lists of frameworks Sprinto supports, no other numbers, features or customer names.
- Subject: fewer than 8 words, refers to the hook or to what you're pitching, never accusatory (never says what they lack or got wrong), no "Raina//" or "Sprinto" prefix, no generic phrases (e.g. "compliance partner", "quick question", "touching base").
${feedback}
Signals: ${JSON.stringify(signals)}
Data: ${JSON.stringify({ ...data, evidence: undefined, certifications_detail: undefined })}`,
    { type: "object", properties: { subject: { type: "string" }, body: { type: "string" }, hook_signal: { type: "string" }, hook_reason: { type: "string" } }, required: ["subject", "body", "hook_signal", "hook_reason"] },
    "You write concise, specific, non-salesy B2B cold emails. Never fabricate.",
  );
}

const ACCUSATORY_SUBJECT = /\b(no|not|without|lack(s|ing)?|missing|still no|don'?t|doesn'?t|haven'?t|hasn'?t|isn'?t)\b/i;
const GENERIC_SUBJECT = /compliance partner|your partner|quick question|touching base|following up|checking in|quick chat|introduction|\bintro\b|let'?s connect|opportunity/i;

/** Post-draft check: returns a list of problems (empty = pass). Code rules first, then a strict LLM audit of every Sprinto claim. */
export async function checkDraft(d: Draft, pitch: Pitch): Promise<string[]> {
  const problems: string[] = [];
  const words = wordCount(d.body);
  if (words > 120) problems.push(`body is ${words} words (max 120)`);
  if (wordCount(d.subject) >= 8) problems.push(`subject has ${wordCount(d.subject)} words (must be under 8)`);
  if (/raina\s*\/\//i.test(d.subject) || /\/\//.test(d.subject)) problems.push('subject has a "Raina//" style prefix');
  if (GENERIC_SUBJECT.test(d.subject)) problems.push(`subject uses a generic phrase ("${d.subject}")`);
  if (/integrations?\b/i.test(d.body)) problems.push("mentions integrations (not an approved claim)");
  const fw = /\b(soc ?2|iso ?27001|gdpr|hipaa|pci(?: dss)?|dpdp|nist|ccpa)\b/gi;
  for (const sentence of d.body.split(/(?<=[.!?])\s+|\n+/)) {
    if (/\b(sprinto|we|our)\b/i.test(sentence) && (sentence.match(fw)?.length ?? 0) >= 2)
      problems.push(`lists frameworks Sprinto supports ("${sentence.trim().slice(0, 80)}") — framework lists are not allowed`);
  }

  if (ACCUSATORY_SUBJECT.test(d.subject)) problems.push(`subject is accusatory / states an absence ("${d.subject}")`);
  const audit = await geminiJSON<{ sprinto_claims: { text: string; approved_phrase_used: string }[]; subject_references_hook_or_pitch: boolean; subject_accusatory: boolean; absence_statements: string[]; hook_is_positive_fact: boolean; pitches_reason: boolean; pitches_held_cert: boolean }>(
    `Audit this cold email strictly.
1. List EVERY statement the email makes about Sprinto (what it does, how fast, how many, who uses it, what it supports, results). Split compound sentences into separate statements. ALSO list implied promises about what the reader gets by working with Sprinto even if Sprinto is not named (e.g. "you don't need to hire staff", "quickly and cost-effectively", "without the overhead", "automatically", "audit-ready", "save time"). Do NOT list statements that only describe the reader's current situation or problem (e.g. "security reviews are slowing your deals", "compliance usually drains engineering time") — those are not claims. For each, approved_phrase_used = the approved phrase it is exactly based on, or "NONE" if it says anything beyond an approved phrase.
   Approved phrases (word for word): ${APPROVED_CLAIMS.map((c) => `"${c}"`).join(", ")}
2. subject_references_hook_or_pitch: does the subject refer to the hook ("${d.hook_signal}") OR to what is being pitched ("${pitch.focus}")? Either one is enough.
3. subject_accusatory: does the subject accuse or criticise the reader, or point out something they lack / haven't done?
4. absence_statements: list every sentence (subject or body) that states, as a fact about the reader's company, that something is absent or missing (e.g. "you list no certifications", "no trust page", "without SOC 2 you...", "you don't have", "lacks"). Empty list if none. Also count sentences that imply they lack it, e.g. "Without SOC 2, reviews stall" or "Not having ISO 27001 means...". Statements about what buyers ask for ("banks ask vendors for SOC 2") are NOT absence statements.
5. hook_is_positive_fact: is the hook ("${d.hook_signal}") a positive fact about them (customer, funding, hiring, expansion, launch) rather than an absence?
6. pitches_reason: is the email's main pitch "${pitch.focus}"?
7. pitches_held_cert: does it pitch or present as a gap any of these certifications they ALREADY hold: ${pitch.held.join(", ") || "(none)"}?
Subject: ${d.subject}
Body:
${d.body}`,
    {
      type: "object",
      properties: {
        sprinto_claims: { type: "array", items: { type: "object", properties: { text: { type: "string" }, approved_phrase_used: { type: "string" } }, required: ["text", "approved_phrase_used"] } },
        subject_references_hook_or_pitch: { type: "boolean" },
        subject_accusatory: { type: "boolean" },
        absence_statements: { type: "array", items: { type: "string" } },
        hook_is_positive_fact: { type: "boolean" },
        pitches_reason: { type: "boolean" },
        pitches_held_cert: { type: "boolean" },
      },
      required: ["sprinto_claims", "subject_references_hook_or_pitch", "subject_accusatory", "absence_statements", "hook_is_positive_fact", "pitches_reason", "pitches_held_cert"],
    },
    "You are a strict compliance reviewer for marketing claims. When unsure, mark a claim as NONE.",
    0,
  );
  for (const c of audit.sprinto_claims) {
    const ok = APPROVED_CLAIMS.some((a) => a.toLowerCase() === c.approved_phrase_used.trim().replace(/^"|"$/g, "").toLowerCase() && d.body.toLowerCase().includes(a.toLowerCase()));
    if (!ok) problems.push(`unapproved Sprinto claim: "${c.text}"`);
  }
  if (!audit.subject_references_hook_or_pitch) problems.push(`subject "${d.subject}" references neither the hook (${d.hook_signal}) nor the pitch`);
  if (audit.subject_accusatory) problems.push(`subject is accusatory ("${d.subject}")`);
  for (const a of audit.absence_statements) problems.push(`states an absence as fact: "${a.slice(0, 90)}" (hooks and claims must be positive, sourced facts)`);
  if (!audit.hook_is_positive_fact) problems.push(`hook is not a positive fact (${d.hook_signal})`);
  if (!audit.pitches_reason) problems.push(`does not pitch the qualifying reason: ${pitch.focus}`);
  if (pitch.held.length && audit.pitches_held_cert) problems.push(`pitches a certification they already hold (${pitch.held.join(", ")})`);
  return problems;
}

export const MAX_DOMAINS_PER_RUN = 10;
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Normalise user input ("https://www.Acme.com/about" → "acme.com") and split into valid / invalid. */
export function cleanDomains(input: string[]): { valid: string[]; invalid: string[] } {
  const norm = [...new Set(input.map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "").replace(/\.$/, "")).filter(Boolean))];
  return { valid: norm.filter((d) => DOMAIN_RE.test(d)), invalid: norm.filter((d) => !DOMAIN_RE.test(d)) };
}

/** Create (or reset) company rows and put them on the work queue (next_phase = 1). */
export async function enqueue(domains: string[]): Promise<{ id: string; domain: string }[]> {
  const out: { id: string; domain: string }[] = [];
  for (const domain of domains) out.push(await resetCompany(domain));
  return out;
}

