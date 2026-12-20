"use client";

import { CloudRain, Droplets } from "lucide-react";
import type { HourlyPoint } from "@/lib/types";
import { WeatherIcon } from "./WeatherIcon";

interface HourlyStripProps {
  hourly: HourlyPoint[];
  modelLoaded: boolean;
}

export function HourlyStrip({ hourly, modelLoaded }: HourlyStripProps) {
  return (
    <section className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_24px_rgba(16,185,129,0.05)] sm:p-5">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h2 className="font-mono text-sm font-semibold uppercase tracking-wide text-emerald-300">
            &gt; 24H_HOURLY_STREAM
          </h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            Hourly conditions in Asia/Colombo (IST, UTC+05:30)
          </p>
        </div>
        <span className="font-mono text-xs text-emerald-500/70">SCROLL &rarr;</span>
      </div>

      <div className="weather-scroll flex gap-3 overflow-x-auto pb-2">
        {hourly.map((point, index) => {
          const isNow = index === 0;
          return (
            <article
              key={point.time}
              className={`flex w-32 shrink-0 flex-col justify-between rounded-lg border p-3 transition ${
                isNow
                  ? "border-emerald-400/70 bg-emerald-950/30 shadow-[0_0_16px_rgba(16,185,129,0.12)]"
                  : "border-emerald-500/20 bg-black/90 hover:border-emerald-500/50"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs font-semibold text-emerald-300">
                  {isNow ? "NOW" : point.hour_label}
                </span>
                <WeatherIcon code={point.weather_code} className="h-4 w-4" />
              </div>

              <div className="my-3">
                <div className="font-mono text-xl font-bold text-white">
                  {point.baseline_temp_c.toFixed(1)}°
                </div>
                {modelLoaded && (
                  <div className="mt-0.5 font-mono text-[11px] text-lime-400">
                    ML {point.ml_temp_c.toFixed(1)}° ({point.delta_c >= 0 ? "+" : ""}
                    {point.delta_c.toFixed(1)}°)
                  </div>
                )}
                <div className="mt-1 truncate text-[11px] text-zinc-400">
                  {point.weather_label}
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-emerald-500/15 pt-2 font-mono text-[11px] text-zinc-400">
                <span className="inline-flex items-center gap-1 text-emerald-300">
                  <CloudRain className="h-3 w-3" />
                  {point.precipitation_probability}%
                </span>
                <span className="inline-flex items-center gap-1">
                  <Droplets className="h-3 w-3 text-emerald-500/70" />
                  {point.relative_humidity}%
                </span>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
