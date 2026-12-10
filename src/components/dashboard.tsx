"use client";

import {
  Activity, ArrowUpRight, CloudLightning, Crosshair, ImageIcon, MapPin, RefreshCw, ScanLine,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Forecast } from "@/lib/weather-types";
import { Conditions, DailyForecast, MapPanel, RainChart } from "./forecast-views";
import { localDate, localTime } from "./weather-display";

type Analysis = { analysis: string; model: string; at: string; createdAt: string };
type AnalysisFailure = { key: string; message: string };
type AnalysisProvider = "gemini" | "ollama";
type AnalysisAvailability = {
  status: "checking" | "ready" | "unconfigured" | "unavailable";
  provider?: AnalysisProvider | null;
  reason?: string;
};
type ForecastRequest = { forecast?: Forecast; loading: boolean; error?: string };

const fallbackWeatherError = "The ICON forecast is temporarily unavailable.";

function AnalysisPanel({ time, availability, pending, result, error, onAnalyze }: {
  time?: string;
  availability: AnalysisAvailability;
  pending: boolean;
  result?: Analysis;
  error?: string;
  onAnalyze: () => void;
}) {
  const { status, provider, reason } = availability;
  const providerLabel = provider === "ollama" ? "Ollama vision" : provider === "gemini" ? "Gemini vision" : "Vision analysis";
  const statusLabel = pending ? "Analyzing frame" : {
    ready: providerLabel,
    unconfigured: provider === "ollama" ? "Ollama unavailable" : "Setup required",
    unavailable: "Unavailable",
    checking: "Checking availability",
  }[status];
  const setupMessage = reason ?? (provider === "ollama"
    ? "Check that WeatherCast can reach Ollama and that Ollama has a vision-capable model installed."
    : provider === "gemini"
      ? <>Enable Gemini usage and set <code>GEMINI_API_KEY</code> on the server.</>
      : <>Choose <code>ollama</code> or <code>gemini</code> for <code>VISION_PROVIDER</code> on the server.</>);

  return (
    <aside className="surface analysis-panel" aria-labelledby="analysis-title">
      <div className="analysis-top">
        <span className="analysis-icon"><Sparkles size={23} strokeWidth={1.65} aria-hidden="true" /></span>
        <span className="analysis-status"><span className={status === "ready" ? "available-dot" : undefined} />{statusLabel}</span>
      </div>
      <h2 id="analysis-title">AI map analysis</h2>
      <p className="analysis-intro">Interpret the rainfall pattern in the selected forecast image.</p>

      <div className="analysis-frame">
        <span className="analysis-frame-icon"><ImageIcon size={17} strokeWidth={1.65} aria-hidden="true" /></span>
        <div><span>Selected frame</span><strong>{time ? `${localDate(time)} · ${localTime(time)} SLST` : "Awaiting forecast"}</strong></div>
      </div>

      <div className="analysis-result" aria-live="polite">
        {result ? (
          <div className="analysis-summary">
            <div className="analysis-result-label">Image interpretation</div>
            <p>{result.analysis}</p>
            <span>{result.model} · {localTime(result.createdAt)} SLST</span>
          </div>
        ) : error ? (
          <div className="analysis-empty analysis-error"><ScanLine size={22} aria-hidden="true" /><p>{error}</p></div>
        ) : (
          <div className="analysis-empty">
            <ScanLine size={24} strokeWidth={1.35} aria-hidden="true" />
            <p>{status === "unconfigured" ? setupMessage : status === "unavailable" ? "Image analysis is temporarily unavailable." : "The interpretation appears here after you analyze a frame."}</p>
          </div>
        )}
      </div>

      <button className="analyze-button" type="button" disabled={!time || status !== "ready" || pending || !!result} onClick={onAnalyze}>
        {pending ? <RefreshCw className="spin" size={16} aria-hidden="true" /> : <Sparkles size={16} aria-hidden="true" />}
        {pending ? "Analyzing…" : result ? "Frame analyzed" : "Analyze frame"}
      </button>
    </aside>
  );
}

export function Dashboard() {
  const [{ forecast, loading, error }, setWeather] = useState<ForecastRequest>({ loading: true });
  const [selectedTime, setSelectedTime] = useState<string>();
  const [playing, setPlaying] = useState(false);
  const [analysisAvailability, setAnalysisAvailability] = useState<AnalysisAvailability>({ status: "checking" });
  const [analyses, setAnalyses] = useState<Record<string, Analysis>>({});
  const [pendingFrame, setPendingFrame] = useState<string>();
  const [analysisFailure, setAnalysisFailure] = useState<AnalysisFailure>();
  const activeRefresh = useRef<AbortController | null>(null);
  const activeAnalysisCheck = useRef<AbortController | null>(null);

  const times = forecast?.mapTimes ?? [];
  const index = Math.max(0, selectedTime ? times.indexOf(selectedTime) : 0);
  const frame = times[index];
  const frameKey = frame ? `${forecast?.fetchedAt}/${frame}` : undefined;

  const refreshAnalysisAvailability = useCallback(async () => {
    if (activeAnalysisCheck.current) return;
    const controller = new AbortController();
    activeAnalysisCheck.current = controller;

    try {
      const response = await fetch("/api/analysis", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("Analysis availability check failed.");
      const { available, provider, reason } = await response.json() as {
        available: boolean;
        provider: AnalysisProvider | null;
        reason?: string;
      };
      if (!controller.signal.aborted) setAnalysisAvailability({ status: available ? "ready" : "unconfigured", provider, reason });
    } catch {
      if (!controller.signal.aborted) setAnalysisAvailability({ status: "unavailable" });
    } finally {
      if (activeAnalysisCheck.current === controller) activeAnalysisCheck.current = null;
    }
  }, []);

  const refresh = useCallback(async () => {
    activeRefresh.current?.abort();
    const controller = new AbortController();
    activeRefresh.current = controller;
    setWeather((previous) => ({ ...previous, loading: true, error: undefined }));
    void refreshAnalysisAvailability();

    try {
      const response = await fetch("/api/weather", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error(fallbackWeatherError);
      const latest = await response.json() as Forecast;
      if (!controller.signal.aborted) setWeather({ forecast: latest, loading: false });
    } catch {
      if (!controller.signal.aborted) {
        setWeather((previous) => ({ ...previous, loading: false, error: fallbackWeatherError }));
      }
    }
  }, [refreshAnalysisAvailability]);

  useEffect(() => {
    const startup = window.setTimeout(() => { void refresh(); }, 0);
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 10 * 60 * 1000);

    return () => {
      window.clearTimeout(startup);
      window.clearInterval(timer);
      activeRefresh.current?.abort();
      activeAnalysisCheck.current?.abort();
      activeAnalysisCheck.current = null;
    };
  }, [refresh]);

  const nextFrame = times[index + 1];
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (nextFrame) setSelectedTime(nextFrame);
      else setPlaying(false);
    }, 1100);
    return () => window.clearTimeout(timer);
  }, [playing, nextFrame]);

  function selectFrame(next: string | undefined) {
    if (!next) return;
    setPlaying(false);
    setSelectedTime(next);
  }

  async function runAnalysis() {
    if (!frame || !frameKey || pendingFrame || analysisAvailability.status !== "ready") return;
    setPlaying(false);
    setPendingFrame(frame);
    setAnalysisFailure(undefined);
    try {
      const response = await fetch("/api/analysis", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ at: frame }),
      });
      const result = await response.json() as Analysis | { error: string };
      if ("error" in result) throw new Error(result.error);
      if (!response.ok || typeof result.analysis !== "string") throw new Error("The analysis service is temporarily unavailable.");
      setAnalyses((previous) => ({ ...previous, [frameKey]: result }));
    } catch (failure) {
      setAnalysisFailure({ key: frameKey, message: failure instanceof Error ? failure.message : "Unable to analyze the frame." });
    } finally {
      setPendingFrame(undefined);
    }
  }

  const hourly = forecast?.hourly.filter(({ time }) => times.includes(time)) ?? [];

  return (
    <>
      <header className="site-header">
        <div className="shell header-inner">
          <Link className="brand" href="/" aria-label="WeatherCast home">
            <span className="brand-icon"><CloudLightning size={22} strokeWidth={2} aria-hidden="true" /></span>
            <span>Weather<span>Cast</span></span>
          </Link>
          <div className="header-right">
            <nav className="header-nav" aria-label="Sections"><a href="#precipitation">Precipitation</a><a href="#hourly">Hourly forecast</a></nav>
            <span className="header-location"><MapPin size={15} aria-hidden="true" /> Colombo, LK</span>
          </div>
        </div>
      </header>

      <main className="shell dashboard">
        <section className="overview" aria-labelledby="dashboard-title">
          <div>
            <div className="location-line"><Crosshair size={14} aria-hidden="true" /> Western Province, Sri Lanka</div>
            <h1 id="dashboard-title">Colombo weather</h1>
          </div>
          <div className="update-area">
            <span className="model-badge"><Activity size={14} aria-hidden="true" /> DWD ICON Global</span>
            <div className="update-line" aria-live="polite">
              <span>{loading ? "Updating forecast…" : forecast ? `Updated ${localTime(forecast.fetchedAt)} SLST` : "Forecast unavailable"}</span>
              <button type="button" className="icon-button refresh-button" aria-label="Refresh forecast" disabled={loading} onClick={() => void refresh()}>
                <RefreshCw className={loading ? "spin" : undefined} size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>

        {error && <p className="forecast-error" role="status">{error}{forecast ? " Showing the last retrieved forecast." : " Use Refresh forecast to try again."}</p>}
        <Conditions current={forecast?.current} />

        <div className="dashboard-grid">
          <MapPanel times={times} index={index} playing={playing} revision={forecast?.fetchedAt} onSelect={(position) => selectFrame(times[position])} onTogglePlay={() => {
            if (!playing && index === times.length - 1) setSelectedTime(times[0]);
            setPlaying(!playing);
          }} />
          <AnalysisPanel
            time={frame}
            availability={analysisAvailability}
            pending={!!pendingFrame}
            result={frameKey ? analyses[frameKey] : undefined}
            error={analysisFailure?.key === frameKey ? analysisFailure?.message : undefined}
            onAnalyze={() => void runAnalysis()}
          />
          <RainChart hourly={hourly} selected={frame} onSelect={selectFrame} />
          <DailyForecast daily={forecast?.daily ?? []} />
        </div>

        <footer className="site-footer">
          <span>All times in Sri Lanka Standard Time (UTC+05:30)</span>
          <a href="https://open-meteo.com/en/docs/dwd-api" target="_blank" rel="noreferrer">Forecast data by Open-Meteo <ArrowUpRight size={13} aria-hidden="true" /></a>
        </footer>
      </main>
    </>
  );
}
