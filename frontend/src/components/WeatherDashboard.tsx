"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CloudSun, Clock, MapPin, RefreshCw } from "lucide-react";
import { API_BASE_URL, fetchAlerts, fetchDistricts, fetchForecast } from "@/lib/api";
import {
  FALLBACK_DISTRICTS,
  type AlertsResponse,
  type District,
  type ForecastResponse,
} from "@/lib/types";
import { AlertsBanner } from "./AlertsBanner";
import { ForecastCharts } from "./ForecastCharts";
import { HourlyStrip } from "./HourlyStrip";
import { KpiRow } from "./KpiRow";

const SriLankaMap = dynamic(() => import("./SriLankaMap"), {
  ssr: false,
  loading: () => (
    <div className="flex h-[470px] w-full items-center justify-center rounded-2xl border border-slate-800 bg-slate-900/75 text-sm text-slate-400">
      Loading Sri Lanka interactive map...
    </div>
  ),
});

function formatColomboClock(date: Date): string {
  return new Intl.DateTimeFormat("en-LK", {
    timeZone: "Asia/Colombo",
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

export function WeatherDashboard() {
  const [districts, setDistricts] = useState<District[]>(FALLBACK_DISTRICTS);
  const [selectedSlug, setSelectedSlug] = useState<string>("kalutara");
  const [forecast, setForecast] = useState<ForecastResponse | null>(null);
  const [alertsData, setAlertsData] = useState<AlertsResponse | null>(null);
  const [loadingForecast, setLoadingForecast] = useState<boolean>(true);
  const [loadingAlerts, setLoadingAlerts] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [colomboTime, setColomboTime] = useState<string>("");

  // Live Asia/Colombo clock
  useEffect(() => {
    setColomboTime(formatColomboClock(new Date()));
    const timer = setInterval(() => {
      setColomboTime(formatColomboClock(new Date()));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Load supported districts & Met Dept alerts on mount
  useEffect(() => {
    const controller = new AbortController();

    fetchDistricts(controller.signal)
      .then((res) => {
        if (res.districts?.length) {
          setDistricts(res.districts);
        }
      })
      .catch(() => {
        // Keep FALLBACK_DISTRICTS if API is unreachable during cold boot
      });

    setLoadingAlerts(true);
    fetchAlerts(controller.signal)
      .then((res) => setAlertsData(res))
      .catch(() => setAlertsData(null))
      .finally(() => setLoadingAlerts(false));

    return () => controller.abort();
  }, []);

  // Load 24h forecast whenever selected district changes
  const loadForecast = useCallback((slug: string, signal?: AbortSignal) => {
    setLoadingForecast(true);
    setError(null);
    fetchForecast(slug, signal)
      .then((data) => {
        setForecast(data);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        const message = err instanceof Error ? err.message : "Failed to load forecast";
        setError(message);
      })
      .finally(() => setLoadingForecast(false));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadForecast(selectedSlug, controller.signal);
    return () => controller.abort();
  }, [selectedSlug, loadForecast]);

  const selectedDistrict = useMemo(
    () => districts.find((d) => d.slug === selectedSlug) ?? districts[0],
    [districts, selectedSlug]
  );

  return (
    <div className="mx-auto flex min-h-screen max-w-7xl flex-col gap-5 px-4 py-6 sm:px-6 lg:px-8">
      {/* Header */}
      <header className="flex flex-col gap-4 rounded-2xl border border-slate-800/90 bg-slate-900/80 p-4 shadow-lg sm:p-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3.5">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-sky-500/15 ring-1 ring-sky-400/30">
            <CloudSun className="h-6 w-6 text-sky-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-white sm:text-2xl">
              Sri Lanka 24-Hour Weather AI
            </h1>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3.5 w-3.5 text-sky-400" />
                {colomboTime ? `${colomboTime} (Asia/Colombo)` : "Asia/Colombo (UTC+05:30)"}
              </span>
              {selectedDistrict && (
                <span className="inline-flex items-center gap-1 text-slate-300">
                  <MapPin className="h-3.5 w-3.5 text-amber-400" />
                  {selectedDistrict.name}, {selectedDistrict.province} Province
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label htmlFor="district-select" className="sr-only">
            Select Sri Lankan District
          </label>
          <select
            id="district-select"
            value={selectedSlug}
            onChange={(e) => setSelectedSlug(e.target.value)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm font-medium text-slate-100 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-500/25"
          >
            {districts.map((d) => (
              <option key={d.slug} value={d.slug}>
                {d.name} ({d.province})
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => loadForecast(selectedSlug)}
            disabled={loadingForecast}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm font-medium text-slate-200 transition hover:border-sky-500/60 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loadingForecast ? "animate-spin text-sky-400" : ""}`} />
            Refresh
          </button>
        </div>
      </header>

      {/* Active Alerts Banner */}
      <AlertsBanner alertsData={alertsData} loading={loadingAlerts} />

      {/* Error State */}
      {error && (
        <div className="rounded-2xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">
          <p className="font-medium">Unable to fetch forecast from backend ({API_BASE_URL})</p>
          <p className="mt-1 text-xs text-rose-300/90">
            {error}. Ensure the FastAPI backend is running and{" "}
            <code className="rounded bg-rose-950/80 px-1 py-0.5">NEXT_PUBLIC_API_BASE_URL</code>{" "}
            points to it.
          </p>
        </div>
      )}

      {/* KPI Summary Row */}
      <KpiRow forecast={forecast} loading={loadingForecast} />

      {/* Charts + Interactive Map */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="lg:col-span-7">
          <ForecastCharts
            hourly={forecast?.hourly ?? []}
            model={forecast?.model}
            districtName={selectedDistrict?.name ?? "Sri Lanka"}
          />
        </div>
        <div className="lg:col-span-5">
          <SriLankaMap
            districts={districts}
            selectedSlug={selectedSlug}
            onSelectDistrict={setSelectedSlug}
          />
        </div>
      </section>

      {/* Scrollable 24-Hour Strip */}
      <HourlyStrip
        hourly={forecast?.hourly ?? []}
        modelLoaded={Boolean(forecast?.model?.loaded)}
      />

      {/* Footer Attribution */}
      <footer className="mt-auto border-t border-slate-800/80 pt-4 pb-2 text-center text-xs text-slate-400">
        <p>
          Weather forecast data by{" "}
          <a
            href="https://open-meteo.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-sky-400 hover:underline"
          >
            Open-Meteo.com
          </a>{" "}
          (licensed under{" "}
          <a
            href="https://creativecommons.org/licenses/by/4.0/"
            target="_blank"
            rel="noopener noreferrer"
            className="text-slate-300 hover:underline"
          >
            CC BY 4.0
          </a>
          ) &middot; Official weather advisories from the{" "}
          <a
            href="https://www.meteo.gov.lk/"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-sky-400 hover:underline"
          >
            Sri Lanka Department of Meteorology
          </a>{" "}
          &middot; Map tiles &copy; OpenStreetMap contributors.
        </p>
      </footer>
    </div>
  );
}
