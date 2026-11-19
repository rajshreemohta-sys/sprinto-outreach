import "server-only";
import { Poc, getHunterCache, setHunterCache } from "./db";

// Docs: GET https://api.hunter.io/v2/domain-search?domain=&api_key=&limit=  (free plan: limit+offset <= 10)
export type HunterEmail = {
  value: string;
  type: "personal" | "generic";
  confidence: number | null;
  first_name: string | null;
  last_name: string | null;
  position: string | null;
  seniority: string | null;
  department: string | null;
};
type HunterResponse = { data?: { organization?: string | null; emails?: HunterEmail[] }; errors?: { details: string }[] };

/** Cached: Hunter is called at most once per domain, ever. */
export async function hunterDomainSearch(domain: string): Promise<{ resp: HunterResponse; cached: boolean }> {
  const hit = await getHunterCache(domain);
  if (hit) return { resp: hit as HunterResponse, cached: true };

  const key = process.env.HUNTER_API_KEY;
  if (!key) throw new Error("HUNTER_API_KEY missing in .env.local");
  const url = `https://api.hunter.io/v2/domain-search?domain=${encodeURIComponent(domain)}&limit=10&api_key=${key}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const json = (await res.json()) as HunterResponse;
  if (!res.ok) throw new Error(`Hunter ${res.status}: ${json.errors?.map((e) => e.details).join("; ") ?? "error"}`);
  // Cache only successful responses (a failure shouldn't burn the domain forever)
  await setHunterCache(domain, json);
  return { resp: json, cached: false };
}

const ROLE = {
  security: /\b(ciso|chief (information )?security|head of (information |cyber ?)?security|security (lead|head|director|officer)|(vp|director)[, ]+(of )?(information )?security|head of it|it (head|director)|director of it|chief information officer|\bcio\b)/i,
  cto: /\b(cto|chief technology|chief technical|head of technology|technology head|(vp|vice president|svp|director)[, ]+(of )?technology)\b/i,
  vpeng: /\b(vp|vice president|head|director|svp)\b[\w ,]*\bengineering\b/i,
  founder: /\b(founder|co-?founder|ceo|chief executive)\b/i,
};
type Bucket = keyof typeof ROLE;
const LABEL: Record<Bucket, string> = { security: "Head of Security / CISO / Head of IT", cto: "CTO", vpeng: "VP / Head of Engineering", founder: "Founder / CEO" };

export function parseEmployees(v: unknown): number | null {
  const nums = String(v ?? "").replace(/,/g, "").match(/\d+/g)?.map(Number);
  if (!nums?.length) return null;
  return nums.length >= 2 ? Math.round((nums[0] + nums[1]) / 2) : nums[0];
}

export function pickPoc(emails: HunterEmail[], employees: number | null): { poc: Poc | null; why: string; skipped: Poc["skipped"] } {
  let band: string;
  let primary: Bucket[];
  if (employees == null) { band = "headcount unknown"; primary = []; }
  else if (employees < 50) { band = `<50 people (~${employees})`; primary = ["founder", "cto"]; }
  else if (employees <= 150) { band = `50–150 people (~${employees})`; primary = ["cto", "vpeng"]; }
  else { band = `150+ people (~${employees})`; primary = ["security"]; }
  const fallback: Bucket[] = ["security", "cto", "vpeng", "founder"];
  const order = [...primary, ...fallback.filter((b) => !primary.includes(b))];

  const named = emails.filter((e) => e.type === "personal" && e.first_name && e.position);
  const skipped: Poc["skipped"] = emails
    .filter((e) => !(e.type === "personal" && e.first_name && e.position))
    .map((e) => ({ name: e.first_name ? `${e.first_name} ${e.last_name ?? ""}`.trim() : e.value, title: e.position ?? "—", reason: e.type === "generic" ? "generic inbox — prefer a named person" : "no name/title on record" }));

  const bucketOf = (e: HunterEmail): Bucket | null => (Object.keys(ROLE) as Bucket[]).find((b) => ROLE[b].test(e.position!)) ?? null;

  for (const b of order) {
    const cands = named.filter((e) => bucketOf(e) === b).sort((a, c) => (c.confidence ?? 0) - (a.confidence ?? 0));
    if (cands.length) {
      const chosen = cands[0];
      for (const e of named) {
        if (e === chosen) continue;
        const eb = bucketOf(e);
        skipped.push({
          name: `${e.first_name} ${e.last_name ?? ""}`.trim(),
          title: e.position!,
          reason: !eb
            ? "not a compliance decision-maker role"
            : eb === b
              ? `same role bucket (${LABEL[b]}) but lower Hunter confidence (${e.confidence ?? "n/a"} vs ${chosen.confidence ?? "n/a"})`
              : `${LABEL[eb]} ranks below ${LABEL[b]} for a ${band} company`,
        });
      }
      const isPrimary = primary.includes(b);
      const why = isPrimary
        ? `Company is ${band}; at this size the ${LABEL[b]} owns the compliance decision. ${chosen.first_name} is the best-matching named contact (Hunter confidence ${chosen.confidence ?? "n/a"}).`
        : `Company is ${band}; no ${primary.map((p) => LABEL[p]).join(" or ") || "size-preferred role"} found in Hunter, so used fallback order (Head of Security → CTO → VP Eng → Founder) and landed on ${LABEL[b]}.`;
      return {
        poc: {
          name: `${chosen.first_name} ${chosen.last_name ?? ""}`.trim(),
          first_name: chosen.first_name!,
          title: chosen.position!,
          email: chosen.value,
          confidence: chosen.confidence,
          role_bucket: LABEL[b],
          reason: why,
          skipped,
          hunter_cached: false,
        },
        why,
        skipped,
      };
    }
  }
  for (const e of named) skipped.push({ name: `${e.first_name} ${e.last_name ?? ""}`.trim(), title: e.position!, reason: "not a compliance decision-maker role" });
  return { poc: null, why: `No named Head of Security, CTO, VP Eng or founder among ${emails.length} Hunter contacts.`, skipped };
}
