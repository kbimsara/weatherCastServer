"use client";

import { AlertTriangle, CheckCircle2, ExternalLink, Radio } from "lucide-react";
import type { AlertsResponse } from "@/lib/types";

interface AlertsBannerProps {
  alertsData: AlertsResponse | null;
  loading: boolean;
}

export function AlertsBanner({ alertsData, loading }: AlertsBannerProps) {
  if (loading && !alertsData) {
    return (
      <div className="rounded-2xl border border-slate-800/80 bg-slate-900/70 px-4 py-3 text-sm text-slate-400">
        Checking Sri Lanka Department of Meteorology advisories...
      </div>
    );
  }

  const alerts = alertsData?.alerts ?? [];

  if (!alerts.length) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-500/20 bg-emerald-950/20 px-4 py-3 text-sm">
        <div className="flex items-center gap-2.5 text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span className="font-medium">No active severe weather advisories</span>
          <span className="hidden text-slate-400 sm:inline">
            — Sri Lanka Department of Meteorology CAP/RSS feed
          </span>
        </div>
        {alertsData?.cache_source && (
          <span className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-900/80 px-2.5 py-0.5 text-xs uppercase tracking-wider text-slate-300">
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
      className={`rounded-2xl border px-4 py-3.5 ${
        isHigh
          ? "border-rose-500/40 bg-rose-950/30 text-rose-100"
          : "border-amber-500/40 bg-amber-950/25 text-amber-100"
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
                className={`rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${
                  isHigh
                    ? "bg-rose-500/20 text-rose-200 ring-1 ring-rose-400/40"
                    : "bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40"
                }`}
              >
                Met Dept Alert ({alerts.length})
              </span>
              <h2 className="text-sm font-semibold">{topAlert.title}</h2>
            </div>
            {topAlert.summary && (
              <p className="text-xs leading-relaxed text-slate-300 line-clamp-2">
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
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/70 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500 hover:text-white"
          >
            Official Advisory
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      </div>
    </div>
  );
}
