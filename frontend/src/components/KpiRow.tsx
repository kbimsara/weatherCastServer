"use client";

import {
  CloudRain,
  Cpu,
  Database,
  Thermometer,
  Wind,
  Zap,
} from "lucide-react";
import type { CacheSource, ForecastResponse } from "@/lib/types";
import { WeatherIcon } from "./WeatherIcon";

interface KpiRowProps {
  forecast: ForecastResponse | null;
  loading: boolean;
}

function cacheBadgeClasses(source?: CacheSource): string {
  switch (source) {
    case "redis":
      return "border-emerald-400/50 bg-emerald-500/15 text-emerald-300";
    case "neon":
      return "border-teal-400/50 bg-teal-500/15 text-teal-300";
    default:
      return "border-lime-400/50 bg-lime-500/15 text-lime-300";
  }
}

export function KpiRow({ forecast, loading }: KpiRowProps) {
  if (loading && !forecast) {
    return (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div
            key={idx}
            className="h-28 animate-pulse rounded-xl border border-emerald-500/20 bg-zinc-950/90"
          />
        ))}
      </div>
    );
  }

  const summary = forecast?.summary;
  const model = forecast?.model;
  const cacheSource = forecast?.cache_source;
  const improvementPct = model?.mae_improvement_pct ?? model?.improvement_pct;

  return (
    <section className="grid grid-cols-2 gap-3 lg:grid-cols-6" aria-label="24-Hour Weather Summary">
      {/* Current Temp */}
      <div className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_20px_rgba(16,185,129,0.05)]">
        <div className="flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-emerald-400/80">
          <span>TEMP_NOW</span>
          <WeatherIcon code={summary?.current_weather_code ?? 0} className="h-4 w-4" />
        </div>
        <div className="mt-2 flex items-baseline gap-2">
          <span className="font-mono text-2xl font-bold tracking-tight text-emerald-300">
            {summary?.current_temp_c !== null && summary?.current_temp_c !== undefined
              ? `${summary.current_temp_c.toFixed(1)}°C`
              : "--"}
          </span>
          {model?.loaded && summary?.current_ml_temp_c != null && (
            <span className="font-mono text-xs text-lime-400">
              ML {summary.current_ml_temp_c.toFixed(1)}°
            </span>
          )}
        </div>
        <p className="mt-1 truncate text-xs text-zinc-400">
          {summary?.current_weather_label ?? "Awaiting telemetry"}
        </p>
      </div>

      {/* 24h High / Low */}
      <div className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_20px_rgba(16,185,129,0.05)]">
        <div className="flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-emerald-400/80">
          <span>24H_RANGE</span>
          <Thermometer className="h-4 w-4 text-emerald-400" />
        </div>
        <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-white">
          {summary?.high_temp_c != null ? `${summary.high_temp_c.toFixed(1)}°` : "--"}
          <span className="mx-1 text-emerald-700">/</span>
          <span className="text-emerald-300/80">
            {summary?.low_temp_c != null ? `${summary.low_temp_c.toFixed(1)}°` : "--"}
          </span>
        </div>
        <p className="mt-1 font-mono text-xs text-zinc-400">
          {model?.loaded && summary?.ml_high_temp_c != null && summary?.ml_low_temp_c != null
            ? `ML ${summary.ml_high_temp_c.toFixed(1)}° / ${summary.ml_low_temp_c.toFixed(1)}°`
            : `HUM ${summary?.avg_humidity ?? "--"}%`}
        </p>
      </div>

      {/* Max Rain Probability */}
      <div className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_20px_rgba(16,185,129,0.05)]">
        <div className="flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-emerald-400/80">
          <span>RAIN_PROB</span>
          <CloudRain className="h-4 w-4 text-emerald-400" />
        </div>
        <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-emerald-300">
          {summary ? `${summary.max_rain_probability}%` : "--"}
        </div>
        <p className="mt-1 font-mono text-xs text-zinc-400">
          24H {summary ? `${summary.total_precipitation_mm.toFixed(1)} mm` : "--"}
        </p>
      </div>

      {/* Peak Wind */}
      <div className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_20px_rgba(16,185,129,0.05)]">
        <div className="flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-emerald-400/80">
          <span>PEAK_WIND</span>
          <Wind className="h-4 w-4 text-emerald-400" />
        </div>
        <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-white">
          {summary ? `${summary.peak_wind_kmh.toFixed(1)}` : "--"}
          <span className="ml-1 text-xs font-normal text-zinc-400">km/h</span>
        </div>
        <p className="mt-1 font-mono text-xs text-zinc-400">
          AVG_HUM {summary?.avg_humidity ?? "--"}%
        </p>
      </div>

      {/* ML vs Open-Meteo */}
      <div className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_20px_rgba(16,185,129,0.05)]">
        <div className="flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-emerald-400/80">
          <span>ML_ENGINE</span>
          <Cpu className={`h-4 w-4 ${model?.loaded ? "text-lime-400" : "text-zinc-500"}`} />
        </div>
        <div className="mt-2 flex items-center gap-2">
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              model?.loaded ? "bg-lime-400 shadow-[0_0_8px_#a3e635]" : "bg-amber-400"
            }`}
          />
          <span className="font-mono text-sm font-semibold text-white">
            {model?.loaded ? "XGBOOST_ON" : "BASELINE"}
          </span>
        </div>
        <p className="mt-1.5 truncate font-mono text-[11px] text-zinc-400">
          {model?.loaded && model.mae != null
            ? `MAE ${model.mae}°C${
                improvementPct != null
                  ? ` (${improvementPct >= 0 ? "+" : ""}${improvementPct.toFixed(1)}%)`
                  : ""
              }`
            : `|Δ| ${summary?.mean_abs_delta_c ?? 0}°C`}
        </p>
      </div>

      {/* Cache Source */}
      <div className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_20px_rgba(16,185,129,0.05)]">
        <div className="flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-emerald-400/80">
          <span>CACHE_TIER</span>
          {cacheSource === "redis" ? (
            <Zap className="h-4 w-4 text-emerald-400" />
          ) : (
            <Database className="h-4 w-4 text-emerald-400" />
          )}
        </div>
        <div className="mt-2">
          <span
            className={`inline-flex items-center rounded border px-2.5 py-0.5 font-mono text-xs font-semibold uppercase tracking-wider ${cacheBadgeClasses(
              cacheSource
            )}`}
          >
            {cacheSource ?? "syncing"}
          </span>
        </div>
        <p className="mt-2 font-mono text-[11px] text-zinc-400">
          {cacheSource === "redis"
            ? "HIT // REDIS_MEM"
            : cacheSource === "neon"
              ? "HIT // NEON_PG"
              : "LIVE // OPEN_METEO"}
        </p>
      </div>
    </section>
  );
}
