import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "LK-WEATHER // 24H Terminal AI",
  description:
    "24-hour district weather telemetry for Sri Lanka powered by Open-Meteo, XGBoost ML, Redis, and Neon Serverless Postgres.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-black text-emerald-50 antialiased selection:bg-emerald-500/30 selection:text-emerald-200">
        {children}
      </body>
    </html>
  );
}
