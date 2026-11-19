import type { Metadata } from "next";
import { Inter_Tight } from "next/font/google";
import Link from "next/link";
import "./globals.css";

const font = Inter_Tight({ subsets: ["latin"], variable: "--font-sans", weight: ["400", "500", "600", "700"] });

export const metadata: Metadata = {
  title: "Sprinto Outreach Agent",
  description: "Qualify → find PoC → personalised email, every decision logged.",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={font.variable}>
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
