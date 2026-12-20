"use client";

import { Droplets, CloudRain } from "lucide-react";
import type { HourlyPoint } from "@/lib/types";
import { WeatherIcon } from "./WeatherIcon";

interface HourlyStripProps {
  hourly: HourlyPoint[];
  modelLoaded: boolean;
}

export function HourlyStrip({ hourly, modelLoaded }: HourlyStripProps) {
  return (
    <section className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 sm:p-5">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold text-white">24-Hour Breakdown</h2>
          <p className="text-xs text-slate-400">
            Hourly conditions in Asia/Colombo (IST, UTC+05:30)
          </p>
        </div>
        <span className="text-xs text-slate-500">Scroll horizontally &rarr;</span>
      </div>

      <div className="weather-scroll flex gap-3 overflow-x-auto pb-2">
        {hourly.map((point, index) => {
          const isNow = index === 0;
          return (
            <article
              key={point.time}
              className={`flex w-32 shrink-0 flex-col justify-between rounded-xl border p-3 transition ${
                isNow
                  ? "border-sky-500/60 bg-sky-950/35"
                  : "border-slate-800 bg-slate-950/70 hover:border-slate-700"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-200">
                  {isNow ? "Now" : point.hour_label}
                </span>
                <WeatherIcon code={point.weather_code} className="h-4 w-4" />
              </div>

              <div className="my-3">
                <div className="text-xl font-bold text-white">
                  {point.baseline_temp_c.toFixed(1)}°
                </div>
                {modelLoaded && (
                  <div className="mt-0.5 text-[11px] text-violet-300">
                    ML {point.ml_temp_c.toFixed(1)}° ({point.delta_c >= 0 ? "+" : ""}
                    {point.delta_c.toFixed(1)}°)
                  </div>
                )}
                <div className="mt-1 truncate text-[11px] text-slate-400">
                  {point.weather_label}
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-slate-800/80 pt-2 text-[11px] text-slate-400">
                <span className="inline-flex items-center gap-1 text-sky-300">
                  <CloudRain className="h-3 w-3" />
                  {point.precipitation_probability}%
                </span>
                <span className="inline-flex items-center gap-1">
                  <Droplets className="h-3 w-3 text-slate-400" />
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
