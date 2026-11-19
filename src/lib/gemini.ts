import "server-only";
import { GoogleGenAI } from "@google/genai";

// Syntax confirmed against @google/genai type definitions:
// ai.models.generateContent({ model, contents, config: { responseMimeType, responseJsonSchema, tools: [{ googleSearch: {} }] } })
// response.text ; response.candidates[0].groundingMetadata.{webSearchQueries, groundingChunks[].web.uri}

let ai: GoogleGenAI | null = null;
function client() {
  if (!ai) {
    if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY missing in .env.local");
    ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return ai;
}
function model() {
  const m = process.env.GEMINI_MODEL;
  if (!m) throw new Error("GEMINI_MODEL missing in .env.local");
  return m;
}

async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const msg = String((e as Error)?.message ?? e);
      if (!/429|500|502|503|504|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|deadline expired|overloaded|fetch failed|timeout|timed out|abort|ECONNRESET/i.test(msg)) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1) ** 2));
    }
  }
  throw last;
}

/** JSON-mode call validated against a JSON schema. */
export async function geminiJSON<T>(prompt: string, schema: object, system?: string, temperature = 0.2): Promise<T> {
  const res = await withRetry(() =>
    client().models.generateContent({
      model: model(),
      contents: prompt,
      config: {
        systemInstruction: system,
        responseMimeType: "application/json",
        responseJsonSchema: schema,
        temperature,
        httpOptions: { timeout: 60_000 }, // a hung call becomes a retry/error instead of a stuck row
      },
    }),
  );
  const text = res.text ?? "";
  try {
    return JSON.parse(text) as T;
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]) as T;
    throw new Error("Gemini returned non-JSON: " + text.slice(0, 200));
  }
}

/** Google Search grounded call (plain text answer + sources). Kept separate from JSON mode. */
export async function geminiGrounded(prompt: string): Promise<{ text: string; sources: string[]; queries: string[] }> {
  const res = await withRetry(() =>
    client().models.generateContent({
      model: model(),
      contents: prompt,
      config: { tools: [{ googleSearch: {} }], temperature: 0, httpOptions: { timeout: 45_000 } },
    }),
  );
  const gm = res.candidates?.[0]?.groundingMetadata;
  const sources = (gm?.groundingChunks ?? [])
    .map((c) => c.web?.title ? `${c.web.title} — ${c.web.uri}` : c.web?.uri)
    .filter(Boolean) as string[];
  return { text: res.text ?? "", sources: sources.slice(0, 6), queries: gm?.webSearchQueries ?? [] };
}
