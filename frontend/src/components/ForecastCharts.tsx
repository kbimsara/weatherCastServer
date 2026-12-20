"use client";

import { useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ForecastSummary, HourlyPoint, ModelMetadata } from "@/lib/types";

interface ForecastChartsProps {
  hourly: HourlyPoint[];
  model?: ModelMetadata;
  summary?: ForecastSummary;
  districtName: string;
}

export function ForecastCharts({
  hourly,
  model,
  summary,
  districtName,
}: ForecastChartsProps) {
  const [showBaseline, setShowBaseline] = useState(true);
  const [showMl, setShowMl] = useState(true);

  const improvementPct = model?.mae_improvement_pct ?? model?.improvement_pct;

  return (
    <div className="flex flex-col gap-4">
      {/* Temperature Comparison Chart */}
      <div className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_24px_rgba(16,185,129,0.05)] sm:p-5">
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="font-mono text-sm font-semibold uppercase tracking-wide text-emerald-300">
              &gt; 24H_TEMP_TELEMETRY // {districtName}
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              Open-Meteo NWP baseline vs. XGBoost 24h lag &amp; monsoon model (°C, Asia/Colombo)
              {model?.loaded && model.mae != null && (
                <span className="ml-1.5 font-mono text-lime-400">
                  · MAE {model.mae}°C
                  {model.rmse != null ? ` / RMSE ${model.rmse}°C` : ""}
                  {improvementPct != null
                    ? ` (${improvementPct >= 0 ? "+" : ""}${improvementPct.toFixed(1)}%)`
                    : ""}
                </span>
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowBaseline((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-mono text-xs font-medium transition ${
                showBaseline
                  ? "border-emerald-400/60 bg-emerald-500/15 text-emerald-200"
                  : "border-zinc-800 bg-black text-zinc-500 hover:text-zinc-300"
              }`}
            >
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              Open-Meteo
            </button>
            <button
              type="button"
              onClick={() => setShowMl((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-mono text-xs font-medium transition ${
                showMl
                  ? "border-lime-400/60 bg-lime-500/15 text-lime-200"
                  : "border-zinc-800 bg-black text-zinc-500 hover:text-zinc-300"
              }`}
            >
              <span className="h-2 w-2 rounded-full bg-lime-400" />
              {model?.loaded ? "XGBoost ML" : "ML (Fallback)"}
            </button>
          </div>
        </div>

        {summary && (
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-emerald-500/20 bg-black/80 px-3 py-1.5 font-mono text-[11px] text-zinc-400">
            <span>
              CALIBRATED_RANGE:{" "}
              <strong className="text-lime-300">
                {summary.ml_low_temp_c?.toFixed(1) ?? "--"}°C –{" "}
                {summary.ml_high_temp_c?.toFixed(1) ?? "--"}°C
              </strong>
            </span>
            <span>
              MEAN_|Δ|:{" "}
              <strong className="text-emerald-300">
                {summary.mean_abs_delta_c.toFixed(2)}°C
              </strong>
            </span>
          </div>
        )}

        <div className="h-64 w-full">
          {hourly.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={hourly} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#064e3b" strokeOpacity={0.55} />
                <XAxis
                  dataKey="hour_label"
                  stroke="#6ee7b7"
                  fontSize={11}
                  tickLine={false}
                  interval={2}
                />
                <YAxis
                  stroke="#6ee7b7"
                  fontSize={11}
                  tickLine={false}
                  domain={["dataMin - 1", "dataMax + 1"]}
                  unit="°"
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#020403",
                    borderColor: "#10b981",
                    borderRadius: "0.5rem",
                    color: "#ecfdf5",
                    fontSize: "12px",
                    fontFamily: "monospace",
                  }}
                  formatter={(value: number, name: string) => [
                    `${Number(value).toFixed(1)} °C`,
                    name,
                  ]}
                />
                <Legend wrapperStyle={{ fontSize: "12px", paddingTop: "8px", fontFamily: "monospace" }} />
                {showBaseline && (
                  <Line
                    type="monotone"
                    dataKey="baseline_temp_c"
                    name="Open-Meteo Baseline"
                    stroke="#10b981"
                    strokeWidth={2.5}
                    dot={{ r: 2.5, fill: "#10b981" }}
                    activeDot={{ r: 5 }}
                  />
                )}
                {showMl && (
                  <Line
                    type="monotone"
                    dataKey="ml_temp_c"
                    name={model?.loaded ? "XGBoost ML" : "ML Fallback"}
                    stroke="#a3e635"
                    strokeWidth={2.5}
                    strokeDasharray={model?.loaded ? undefined : "5 4"}
                    dot={{ r: 2.5, fill: "#a3e635" }}
                    activeDot={{ r: 5 }}
                  />
                )}
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="flex h-full items-center justify-center font-mono text-xs text-emerald-500/60">
              &gt; NO_TEMPERATURE_TELEMETRY
            </div>
          )}
        </div>
      </div>

      {/* Hourly Precipitation Probability Bar Chart */}
      <div className="rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_24px_rgba(16,185,129,0.05)] sm:p-5">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="font-mono text-sm font-semibold uppercase tracking-wide text-emerald-300">
              &gt; PRECIPITATION_PROBABILITY_24H
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              Hourly rain probability (%) over the next 24 hours
            </p>
          </div>
        </div>

        <div className="h-48 w-full">
          {hourly.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={hourly} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#064e3b" strokeOpacity={0.55} vertical={false} />
                <XAxis
                  dataKey="hour_label"
                  stroke="#6ee7b7"
                  fontSize={11}
                  tickLine={false}
                  interval={2}
                />
                <YAxis
                  stroke="#6ee7b7"
                  fontSize={11}
                  tickLine={false}
                  domain={[0, 100]}
                  unit="%"
                />
                <Tooltip
                  cursor={{ fill: "rgba(16, 185, 129, 0.1)" }}
                  contentStyle={{
                    backgroundColor: "#020403",
                    borderColor: "#10b981",
                    borderRadius: "0.5rem",
                    color: "#ecfdf5",
                    fontSize: "12px",
                    fontFamily: "monospace",
                  }}
                  formatter={(value: number) => [`${value}%`, "Rain Probability"]}
                />
                <Bar
                  dataKey="precipitation_probability"
                  name="Rain Probability"
                  fill="#10b981"
                  radius={[3, 3, 0, 0]}
                />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="flex h-full items-center justify-center font-mono text-xs text-emerald-500/60">
              &gt; NO_PRECIPITATION_DATA
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
