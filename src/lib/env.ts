import "server-only";

/** Names only — values are never returned or logged. */
export function missingEnv(): string[] {
  const need = ["GEMINI_API_KEY", "GEMINI_MODEL", "HUNTER_API_KEY", "DATABASE_URL", "MY_EMAIL"];
  const missing = need.filter((k) => !process.env[k]?.trim());
  if (!process.env.RESEND_API_KEY?.trim() && !(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD)) missing.push("RESEND_API_KEY");
  return missing;
}
