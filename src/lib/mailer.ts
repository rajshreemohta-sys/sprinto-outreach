import "server-only";
import nodemailer from "nodemailer";

type Result = { ok: boolean; error?: string; attempts: number; via: string };

/**
 * SAFETY: the recipient is ALWAYS process.env.MY_EMAIL. This function takes no "to" argument,
 * so prospect addresses can never be emailed by the pipeline.
 *
 * Transport: Resend (same setup as your other projects) when RESEND_API_KEY is set,
 * otherwise Gmail SMTP with an app password. One retry on failure.
 */
export async function sendToMe(subject: string, text: string): Promise<Result> {
  const to = process.env.MY_EMAIL;
  if (!to) return { ok: false, error: "MY_EMAIL missing", attempts: 0, via: "none" };

  const useResend = !!process.env.RESEND_API_KEY;
  const via = useResend ? "Resend" : "Gmail SMTP";
  const sendOnce = useResend ? () => viaResend(to, subject, text) : () => viaGmail(to, subject, text);

  let lastErr = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await sendOnce();
      return { ok: true, attempts: attempt, via };
    } catch (e) {
      lastErr = (e as Error).message;
      if (attempt === 1) await new Promise((r) => setTimeout(r, 2000));
    }
  }
  return { ok: false, error: lastErr, attempts: 2, via };
}

// Same call shape as aangan-studio/src/lib/resend.ts (POST https://api.resend.com/emails)
async function viaResend(to: string, subject: string, text: string) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.RESEND_FROM || "Raina <onboarding@resend.dev>",
      to: [to],
      subject,
      text,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function viaGmail(to: string, subject: string, text: string) {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) throw new Error("GMAIL_USER / GMAIL_APP_PASSWORD missing");
  const transport = nodemailer.createTransport({ service: "gmail", auth: { user, pass }, connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 20_000 });
  await transport.sendMail({ from: `"Raina" <${user}>`, to, subject, text });
}
