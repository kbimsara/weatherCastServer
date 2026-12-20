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
      return "border-rose-500/30 bg-rose-500/15 text-rose-300";
    case "neon":
      return "border-emerald-500/30 bg-emerald-500/15 text-emerald-300";
    default:
      return "border-sky-500/30 bg-sky-500/15 text-sky-300";
  }
}

export function KpiRow({ forecast, loading }: KpiRowProps) {
  if (loading && !forecast) {
    return (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div
            key={idx}
            className="h-28 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/60"
          />
        ))}
      </div>
    );
  }

  const summary = forecast?.summary;
  const model = forecast?.model;
  const cacheSource = forecast?.cache_source;

  return (
    <section className="grid grid-cols-2 gap-3 lg:grid-cols-6" aria-label="24-Hour Weather Summary">
      {/* Current Temp */}
      <div className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 shadow-sm">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>Current Temp</span>
          <WeatherIcon code={summary?.current_weather_code ?? 0} className="h-4 w-4" />
        </div>
        <div className="mt-2 flex items-baseline gap-2">
          <span className="text-2xl font-bold tracking-tight text-white">
            {summary?.current_temp_c !== null && summary?.current_temp_c !== undefined
              ? `${summary.current_temp_c.toFixed(1)}°C`
              : "--"}
          </span>
          {summary?.current_ml_temp_c != null && (
            <span className="rounded-md bg-violet-500/15 px-1.5 py-0.5 text-[11px] font-medium text-violet-300">
              ML {summary.current_ml_temp_c.toFixed(1)}°
            </span>
          )}
        </div>
        <p className="mt-1 truncate text-xs text-slate-400">
          {summary?.current_weather_label ?? "Awaiting data"}
        </p>
      </div>

      {/* 24h High / Low */}
      <div className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 shadow-sm">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>24h High / Low</span>
          <Thermometer className="h-4 w-4 text-amber-400" />
        </div>
        <div className="mt-2 text-2xl font-bold tracking-tight text-white">
          {summary?.high_temp_c != null ? `${summary.high_temp_c.toFixed(1)}°` : "--"}
          <span className="mx-1 text-slate-600">/</span>
          <span className="text-slate-300">
            {summary?.low_temp_c != null ? `${summary.low_temp_c.toFixed(1)}°` : "--"}
          </span>
        </div>
        <p className="mt-1 truncate text-xs text-slate-400">
          {summary?.ml_high_temp_c != null && summary?.ml_low_temp_c != null
            ? `ML ${summary.ml_high_temp_c.toFixed(1)}° / ${summary.ml_low_temp_c.toFixed(1)}°`
            : `Avg humidity ${summary?.avg_humidity ?? "--"}%`}
        </p>
      </div>

      {/* Max Rain Probability */}
      <div className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 shadow-sm">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>Max Rain Prob</span>
          <CloudRain className="h-4 w-4 text-sky-400" />
        </div>
        <div className="mt-2 text-2xl font-bold tracking-tight text-sky-300">
          {summary ? `${summary.max_rain_probability}%` : "--"}
        </div>
        <p className="mt-1 text-xs text-slate-400">
          24h total {summary ? `${summary.total_precipitation_mm.toFixed(1)} mm` : "--"}
        </p>
      </div>

      {/* Peak Wind */}
      <div className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 shadow-sm">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>Peak Wind</span>
          <Wind className="h-4 w-4 text-teal-400" />
        </div>
        <div className="mt-2 text-2xl font-bold tracking-tight text-white">
          {summary ? `${summary.peak_wind_kmh.toFixed(1)}` : "--"}
          <span className="ml-1 text-sm font-normal text-slate-400">km/h</span>
        </div>
        <p className="mt-1 text-xs text-slate-400">10m surface wind</p>
      </div>

      {/* Model Status */}
      <div className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 shadow-sm">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>ML vs Open-Meteo</span>
          <Cpu className={`h-4 w-4 ${model?.loaded ? "text-violet-400" : "text-slate-500"}`} />
        </div>
        <div className="mt-2 flex items-center gap-2">
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              model?.loaded ? "bg-violet-400" : "bg-amber-400"
            }`}
          />
          <span className="text-base font-semibold text-white">
            {model?.loaded ? "XGBoost Active" : "Baseline Mode"}
          </span>
        </div>
        <p className="mt-1 truncate text-xs text-slate-400">
          {model?.loaded && model.mae != null
            ? `MAE ${model.mae}°C${model.rmse != null ? ` · RMSE ${model.rmse}°C` : ""} · Δ ${summary?.mean_abs_delta_c ?? 0}°C`
            : `Δ ${summary?.mean_abs_delta_c ?? 0}°C · Run train.py for ML`}
        </p>
      </div>

      {/* Cache Source */}
      <div className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 shadow-sm">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>Cache Layer</span>
          {cacheSource === "redis" ? (
            <Zap className="h-4 w-4 text-rose-400" />
          ) : (
            <Database className="h-4 w-4 text-emerald-400" />
          )}
        </div>
        <div className="mt-2">
          <span
            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wider ${cacheBadgeClasses(
              cacheSource
            )}`}
          >
            {cacheSource ?? "loading"}
          </span>
        </div>
        <p className="mt-2 text-xs text-slate-400">
          {cacheSource === "redis"
            ? "Served from Oracle Redis"
            : cacheSource === "neon"
              ? "Served from Neon Postgres"
              : "Fetched live Open-Meteo"}
        </p>
      </div>
    </section>
  );
}
