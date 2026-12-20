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

  return (
    <div className="flex flex-col gap-4">
      {/* Temperature Comparison Chart */}
      <div className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 sm:p-5">
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-white">
              24-Hour Temperature Forecast — {districtName}
            </h2>
            <p className="text-xs text-slate-400">
              Open-Meteo NWP baseline vs. XGBoost 24h lag &amp; monsoon model (°C, Asia/Colombo)
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowBaseline((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                showBaseline
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                  : "border-slate-700 bg-slate-950/60 text-slate-400 hover:text-slate-200"
              }`}
            >
              <span className="h-2 w-2 rounded-full bg-sky-400" />
              Open-Meteo Baseline
            </button>
            <button
              type="button"
              onClick={() => setShowMl((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                showMl
                  ? "border-violet-500/50 bg-violet-500/15 text-violet-200"
                  : "border-slate-700 bg-slate-950/60 text-slate-400 hover:text-slate-200"
              }`}
            >
              <span className="h-2 w-2 rounded-full bg-violet-400" />
              {model?.loaded ? "XGBoost ML" : "ML (Fallback)"}
            </button>
          </div>
        </div>

        {/* ML vs Open-Meteo Accuracy & 24h Calibration Comparison */}
        <div className="mb-4 grid grid-cols-2 gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs sm:grid-cols-4">
          <div>
            <span className="block text-[11px] text-slate-400">Open-Meteo 24h</span>
            <span className="font-semibold text-sky-300">
              {summary?.high_temp_c != null && summary?.low_temp_c != null
                ? `${summary.high_temp_c.toFixed(1)}° / ${summary.low_temp_c.toFixed(1)}°C`
                : "--"}
            </span>
          </div>
          <div>
            <span className="block text-[11px] text-slate-400">ML Calibrated 24h</span>
            <span className="font-semibold text-violet-300">
              {summary?.ml_high_temp_c != null && summary?.ml_low_temp_c != null
                ? `${summary.ml_high_temp_c.toFixed(1)}° / ${summary.ml_low_temp_c.toFixed(1)}°C`
                : "--"}
            </span>
          </div>
          <div>
            <span className="block text-[11px] text-slate-400">Mean |Δ| (24h)</span>
            <span className="font-semibold text-white">
              {summary?.mean_abs_delta_c != null
                ? `${summary.mean_abs_delta_c.toFixed(2)} °C`
                : "--"}
            </span>
          </div>
          <div>
            <span className="block text-[11px] text-slate-400">Validation Error</span>
            <span className="font-semibold text-emerald-300">
              {model?.loaded && model.mae != null
                ? `MAE ${model.mae}° / RMSE ${model.rmse ?? "--"}°`
                : "Baseline fallback"}
              {model?.improvement_pct != null ? ` (${model.improvement_pct > 0 ? "+" : ""}${model.improvement_pct}%)` : ""}
            </span>
          </div>
        </div>

        <div className="h-64 w-full">
          {hourly.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={hourly} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis
                  dataKey="hour_label"
                  stroke="#94a3b8"
                  fontSize={11}
                  tickLine={false}
                  interval={2}
                />
                <YAxis
                  stroke="#94a3b8"
                  fontSize={11}
                  tickLine={false}
                  domain={["dataMin - 1", "dataMax + 1"]}
                  unit="°"
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#0f172a",
                    borderColor: "#334155",
                    borderRadius: "0.75rem",
                    color: "#f8fafc",
                    fontSize: "12px",
                  }}
                  formatter={(value: number, name: string) => [
                    `${Number(value).toFixed(1)} °C`,
                    name,
                  ]}
                />
                <Legend wrapperStyle={{ fontSize: "12px", paddingTop: "8px" }} />
                {showBaseline && (
                  <Line
                    type="monotone"
                    dataKey="baseline_temp_c"
                    name="Open-Meteo Baseline"
                    stroke="#38bdf8"
                    strokeWidth={2.5}
                    dot={{ r: 2.5, fill: "#38bdf8" }}
                    activeDot={{ r: 5 }}
                  />
                )}
                {showMl && (
                  <Line
                    type="monotone"
                    dataKey="ml_temp_c"
                    name={model?.loaded ? "XGBoost ML" : "ML Fallback"}
                    stroke="#a78bfa"
                    strokeWidth={2.5}
                    strokeDasharray={model?.loaded ? undefined : "5 4"}
                    dot={{ r: 2.5, fill: "#a78bfa" }}
                    activeDot={{ r: 5 }}
                  />
                )}
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-slate-500">
              No temperature data available
            </div>
          )}
        </div>
      </div>

      {/* Hourly Precipitation Probability Bar Chart */}
      <div className="rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 sm:p-5">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-white">
              Hourly Precipitation Probability
            </h2>
            <p className="text-xs text-slate-400">
              Chance of rain (%) over the next 24 hours
            </p>
          </div>
        </div>

        <div className="h-48 w-full">
          {hourly.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={hourly} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                <XAxis
                  dataKey="hour_label"
                  stroke="#94a3b8"
                  fontSize={11}
                  tickLine={false}
                  interval={2}
                />
                <YAxis
                  stroke="#94a3b8"
                  fontSize={11}
                  tickLine={false}
                  domain={[0, 100]}
                  unit="%"
                />
                <Tooltip
                  cursor={{ fill: "rgba(56, 189, 248, 0.08)" }}
                  contentStyle={{
                    backgroundColor: "#0f172a",
                    borderColor: "#334155",
                    borderRadius: "0.75rem",
                    color: "#f8fafc",
                    fontSize: "12px",
                  }}
                  formatter={(value: number) => [`${value}%`, "Rain Probability"]}
                />
                <Bar
                  dataKey="precipitation_probability"
                  name="Rain Probability"
                  fill="#0ea5e9"
                  radius={[4, 4, 0, 0]}
                />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-slate-500">
              No precipitation data available
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
