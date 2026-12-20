"use client";

import { AlertTriangle, ExternalLink, Radio, ShieldCheck } from "lucide-react";
import type { AlertsResponse } from "@/lib/types";

interface AlertsBannerProps {
  alertsData: AlertsResponse | null;
  loading: boolean;
}

export function AlertsBanner({ alertsData, loading }: AlertsBannerProps) {
  if (loading && !alertsData) {
    return (
      <div className="rounded-xl border border-emerald-500/20 bg-zinc-950/90 px-4 py-3 font-mono text-xs text-emerald-400/70">
        &gt; POLLING MET_DEPT_CAP_FEED...
      </div>
    );
  }

  const alerts = alertsData?.alerts ?? [];

  if (!alerts.length) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-950/15 px-4 py-3 text-xs sm:text-sm">
        <div className="flex items-center gap-2.5 text-emerald-300">
          <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
          <span className="font-mono font-semibold tracking-tight">
            [OK] NO_ACTIVE_SEVERE_ADVISORIES
          </span>
          <span className="hidden text-emerald-500/70 sm:inline">
            — Sri Lanka Department of Meteorology CAP/RSS feed
          </span>
        </div>
        {alertsData?.cache_source && (
          <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-black px-2.5 py-0.5 font-mono text-[11px] uppercase tracking-wider text-emerald-300">
            <Radio className="h-3 w-3 text-emerald-400" />
            {alertsData.cache_source}
          </span>
        )}
      </div>
    );
  }

  const topAlert = alerts[0];
  const isHigh = topAlert.severity === "high";

  return (
    <div
      className={`rounded-xl border px-4 py-3.5 ${
        isHigh
          ? "border-rose-500/50 bg-rose-950/20 text-rose-100 shadow-[0_0_20px_rgba(244,63,94,0.08)]"
          : "border-amber-500/50 bg-amber-950/20 text-amber-100 shadow-[0_0_20px_rgba(245,158,11,0.08)]"
      }`}
    >
      <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
        <div className="flex items-start gap-3">
          <AlertTriangle
            className={`mt-0.5 h-5 w-5 shrink-0 ${
              isHigh ? "text-rose-400" : "text-amber-400"
            }`}
          />
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold uppercase tracking-wide ${
                  isHigh
                    ? "bg-rose-500/20 text-rose-200 ring-1 ring-rose-400/40"
                    : "bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40"
                }`}
              >
                MET_ALERT ({alerts.length})
              </span>
              <h2 className="text-sm font-semibold">{topAlert.title}</h2>
            </div>
            {topAlert.summary && (
              <p className="text-xs leading-relaxed text-zinc-300 line-clamp-2">
                {topAlert.summary}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2 pl-8 md:pl-0">
          <a
            href={topAlert.link || "https://was.meteo.gov.lk/cap/rss.xml"}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-black px-3 py-1.5 font-mono text-xs font-medium text-emerald-300 transition hover:border-emerald-400 hover:text-emerald-200"
          >
            ADVISORY_SRC
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      </div>
    </div>
  );
}
