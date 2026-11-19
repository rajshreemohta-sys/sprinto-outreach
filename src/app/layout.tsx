import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";


export const metadata: Metadata = {
  title: "Sprinto Outreach Agent",
  description: "Qualify → find PoC → personalised email, every decision logged.",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* Loaded by the browser (not at build time), so a Google Fonts hiccup can never break a deploy. */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        {/* eslint-disable-next-line @next/next/no-page-custom-font */}
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@400;500;600;700&display=swap" />
      </head>
      <body>
        <div className="topbar">Internal tool · Emails are only ever sent to your own inbox (MY_EMAIL), never to prospects →</div>
        <nav className="nav">
          <div className="nav-in">
            <Link href="/" className="logo"><span className="logo-mark" />SPRINTO<small>Outreach Agent</small></Link>
            <div className="nav-links">
              <Link href="/">Run</Link>
              <Link href="/companies">Companies</Link>
            </div>
            <div className="nav-actions">
              {process.env.APP_PASSWORD && <form action="/api/logout" method="post"><button className="btn-link" type="submit">Log out</button></form>}
            </div>
          </div>
        </nav>
        {children}
        <footer className="footer"><div className="wrap">Sprinto Outreach Agent · MVP · Every decision is saved with its reason.</div></footer>
      </body>
    </html>
  );
}
