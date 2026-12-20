"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CloudSun,
  Clock,
  LocateFixed,
  LogIn,
  LogOut,
  MapPin,
  RefreshCw,
} from "lucide-react";
import {
  fetchAlerts,
  fetchCurrentUser,
  fetchDistricts,
  fetchForecast,
  fetchNearestDistrict,
  findNearestDistrictLocal,
} from "@/lib/api";
import {
  FALLBACK_DISTRICTS,
  type AlertsResponse,
  type AuthLoginResponse,
  type District,
  type ForecastResponse,
} from "@/lib/types";
import { AlertsBanner } from "./AlertsBanner";
import { DiscordPanel } from "./DiscordPanel";
import { ForecastCharts } from "./ForecastCharts";
import { HourlyStrip } from "./HourlyStrip";
import { KpiRow } from "./KpiRow";
import { LoginModal } from "./LoginModal";

// ── Constants ──

const AUTH_TOKEN_KEY = "weathercast_auth_token";
const AUTH_USER_KEY = "weathercast_auth_user";

const SriLankaMap = dynamic(() => import("./SriLankaMap"), {
  ssr: false,
  loading: () => (
    <div className="flex h-[470px] w-full items-center justify-center rounded-2xl border border-slate-800 bg-slate-900/75 text-sm text-slate-400">
      Loading Sri Lanka interactive map...
    </div>
  ),
});

interface GpsDetectionInfo {
  lat: number;
  lon: number;
  distanceKm: number;
  districtName: string;
  usedFallback: boolean;
}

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

  // Mobile & GPS state
  const [isMobile, setIsMobile] = useState<boolean>(false);
  const [gpsLoading, setGpsLoading] = useState<boolean>(false);
  const [gpsInfo, setGpsInfo] = useState<GpsDetectionInfo | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);

  // Auth & Discord state
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUsername, setAuthUsername] = useState<string | null>(null);
  const [loginOpen, setLoginOpen] = useState<boolean>(false);

  // Live Asia/Colombo clock
  useEffect(() => {
    setColomboTime(formatColomboClock(new Date()));
    const timer = setInterval(() => {
      setColomboTime(formatColomboClock(new Date()));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Track mobile viewport width (< 768px) for prominent GPS quick-action
  useEffect(() => {
    const checkViewport = () => setIsMobile(window.innerWidth < 768);
    checkViewport();
    window.addEventListener("resize", checkViewport);
    return () => window.removeEventListener("resize", checkViewport);
  }, []);

  // Restore bearer token from localStorage & verify session
  useEffect(() => {
    const storedToken = window.localStorage.getItem(AUTH_TOKEN_KEY);
    const storedUser = window.localStorage.getItem(AUTH_USER_KEY);
    if (!storedToken) return;

    setAuthToken(storedToken);
    if (storedUser) setAuthUsername(storedUser);

    const controller = new AbortController();
    fetchCurrentUser(storedToken, controller.signal)
      .then((me) => {
        setAuthUsername(me.username);
        window.localStorage.setItem(AUTH_USER_KEY, me.username);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        window.localStorage.removeItem(AUTH_TOKEN_KEY);
        window.localStorage.removeItem(AUTH_USER_KEY);
        setAuthToken(null);
        setAuthUsername(null);
      });

    return () => controller.abort();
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

  const handleUseGps = useCallback(() => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGpsError("Geolocation is not supported by this browser.");
      return;
    }

    setGpsLoading(true);
    setGpsError(null);

    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const lat = position.coords.latitude;
        const lon = position.coords.longitude;
        try {
          const nearest = await fetchNearestDistrict(lat, lon);
          setSelectedSlug(nearest.district.slug);
          setGpsInfo({
            lat,
            lon,
            distanceKm: nearest.distance_km,
            districtName: nearest.district.name,
            usedFallback: false,
          });
        } catch {
          // Offline or API unreachable: fall back to client-side Haversine
          const localNearest = findNearestDistrictLocal(lat, lon, districts);
          setSelectedSlug(localNearest.district.slug);
          setGpsInfo({
            lat,
            lon,
            distanceKm: localNearest.distance_km,
            districtName: localNearest.district.name,
            usedFallback: true,
          });
        } finally {
          setGpsLoading(false);
        }
      },
      (geoErr) => {
        const message =
          geoErr.code === geoErr.PERMISSION_DENIED
            ? "Location permission denied. Please allow GPS access or select a district manually."
            : geoErr.message || "Unable to retrieve GPS coordinates.";
        setGpsError(message);
        setGpsLoading(false);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  }, [districts]);

  const handleLoginSuccess = useCallback((auth: AuthLoginResponse) => {
    window.localStorage.setItem(AUTH_TOKEN_KEY, auth.access_token);
    window.localStorage.setItem(AUTH_USER_KEY, auth.username);
    setAuthToken(auth.access_token);
    setAuthUsername(auth.username);
  }, []);

  const handleSignOut = useCallback(() => {
    window.localStorage.removeItem(AUTH_TOKEN_KEY);
    window.localStorage.removeItem(AUTH_USER_KEY);
    setAuthToken(null);
    setAuthUsername(null);
  }, []);

  const selectedDistrict = useMemo(
    () => districts.find((d) => d.slug === selectedSlug) ?? districts[0],
    [districts, selectedSlug]
  );

  return (
    <div className="mx-auto flex min-h-screen max-w-7xl flex-col gap-5 px-4 py-6 sm:px-6 lg:px-8">
      {/* Header */}
      <header className="flex flex-col gap-4 rounded-xl border border-emerald-500/35 bg-zinc-950/95 p-4 shadow-[0_0_28px_rgba(16,185,129,0.08)] sm:p-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3.5">
          <div className="flex h-11 w-11 items-center justify-center rounded-lg bg-emerald-500/15 ring-1 ring-emerald-400/40">
            <CloudSun className="h-6 w-6 text-emerald-400" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="rounded border border-emerald-500/40 bg-black px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-widest text-emerald-400">
                SYS://LK-WEATHER-AI
              </span>
              <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
            </div>
            <h1 className="mt-1 font-mono text-lg font-bold tracking-tight text-white sm:text-xl">
              Sri Lanka 24-Hour Weather AI
            </h1>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-zinc-400">
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3.5 w-3.5 text-emerald-400" />
                {colomboTime ? `${colomboTime} (Asia/Colombo)` : "Asia/Colombo (UTC+05:30)"}
              </span>
              {selectedDistrict && (
                <span className="inline-flex items-center gap-1 text-emerald-300">
                  <MapPin className="h-3.5 w-3.5 text-lime-400" />
                  {selectedDistrict.name}, {selectedDistrict.province}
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
            className="rounded-lg border border-emerald-500/35 bg-black px-3.5 py-2 font-mono text-xs font-medium text-emerald-100 outline-none transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
          >
            {districts.map((d) => (
              <option key={d.slug} value={d.slug}>
                {d.name} ({d.province})
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleUseGps}
            disabled={gpsLoading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3.5 py-2 font-mono text-xs font-medium text-emerald-300 transition hover:border-emerald-400 hover:text-white disabled:opacity-50"
          >
            <LocateFixed className={`h-4 w-4 ${gpsLoading ? "animate-pulse text-emerald-400" : ""}`} />
            {gpsLoading ? "LOCATING..." : "USE_GPS"}
          </button>

          <button
            type="button"
            onClick={() => loadForecast(selectedSlug)}
            disabled={loadingForecast}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-black px-3.5 py-2 font-mono text-xs font-medium text-emerald-200 transition hover:border-emerald-400 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loadingForecast ? "animate-spin text-emerald-400" : ""}`} />
            SYNC
          </button>

          {authToken ? (
            <button
              type="button"
              onClick={handleSignOut}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-black px-3.5 py-2 font-mono text-xs font-medium text-rose-300 transition hover:border-rose-400 hover:text-white"
            >
              <LogOut className="h-4 w-4 text-rose-400" />
              SIGN_OUT
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setLoginOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 font-mono text-xs font-bold text-black transition hover:bg-emerald-400"
            >
              <LogIn className="h-4 w-4" />
              SIGN_IN
            </button>
          )}
        </div>
      </header>

      {/* Mobile Prominent GPS Quick-Action (< 768px) */}
      {isMobile && (
        <div className="md:hidden">
          <button
            type="button"
            onClick={handleUseGps}
            disabled={gpsLoading}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/50 bg-emerald-950/35 px-4 py-3 font-mono text-xs font-semibold text-emerald-200 shadow-[0_0_16px_rgba(16,185,129,0.1)] transition active:scale-[0.99] disabled:opacity-50"
          >
            <LocateFixed className={`h-4 w-4 text-emerald-400 ${gpsLoading ? "animate-pulse" : ""}`} />
            {gpsLoading ? "DETECTING_NEAREST_NODE..." : "DETECT_LOCATION // USE_GPS"}
          </button>
        </div>
      )}

      {/* GPS Detection Status */}
      {gpsInfo && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-500/30 bg-emerald-950/20 px-4 py-2.5 text-xs text-emerald-200">
          <div className="flex items-center gap-2">
            <LocateFixed className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>
              GPS detected{" "}
              <span className="font-mono text-emerald-100">
                {gpsInfo.lat.toFixed(4)}, {gpsInfo.lon.toFixed(4)}
              </span>{" "}
              &rarr; Nearest district:{" "}
              <strong className="text-white">{gpsInfo.districtName}</strong> (
              {gpsInfo.distanceKm.toFixed(1)} km away
              {gpsInfo.usedFallback ? " · offline Haversine" : ""})
            </span>
          </div>
          <button
            type="button"
            onClick={() => setGpsInfo(null)}
            className="text-emerald-300/80 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {gpsError && (
        <div className="flex items-center justify-between gap-2 rounded-2xl border border-amber-500/40 bg-amber-950/25 px-4 py-2.5 text-xs text-amber-200">
          <span>{gpsError}</span>
          <button
            type="button"
            onClick={() => setGpsError(null)}
            className="text-amber-300/80 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Discord Notifications Drawer/Panel (Signed In) */}
      {authToken && authUsername && (
        <DiscordPanel
          token={authToken}
          username={authUsername}
          districts={districts}
          selectedDistrict={selectedDistrict}
          onAuthExpired={handleSignOut}
        />
      )}

      {/* Active Alerts Banner */}
      <AlertsBanner alertsData={alertsData} loading={loadingAlerts} />

      {/* Error State (no internal URLs, IPs, or env names exposed) */}
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/25 px-4 py-3 font-mono text-xs text-rose-200">
          <div>
            <p className="font-semibold">[WARN] TELEMETRY_UNAVAILABLE</p>
            <p className="mt-1 text-rose-300/80">
              Unable to load live forecast data right now. Please retry in a moment.
            </p>
          </div>
          <button
            type="button"
            onClick={() => loadForecast(selectedSlug)}
            className="rounded-lg border border-rose-400/40 bg-black px-3 py-1.5 font-mono text-xs font-medium text-rose-200 transition hover:border-rose-300 hover:text-white"
          >
            RETRY
          </button>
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
            summary={forecast?.summary}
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
      <footer className="mt-auto border-t border-emerald-500/20 pt-4 pb-2 text-center font-mono text-[11px] text-zinc-400">
        <p>
          Weather data by{" "}
          <a
            href="https://open-meteo.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-emerald-400 hover:underline"
          >
            Open-Meteo.com
          </a>{" "}
          (
          <a
            href="https://creativecommons.org/licenses/by/4.0/"
            target="_blank"
            rel="noopener noreferrer"
            className="text-emerald-300/80 hover:underline"
          >
            CC BY 4.0
          </a>
          ) &middot; Advisories:{" "}
          <a
            href="https://www.meteo.gov.lk/"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-emerald-400 hover:underline"
          >
            Sri Lanka Dept. of Meteorology
          </a>{" "}
          &middot; Map &copy; OpenStreetMap contributors.
        </p>
      </footer>

      <LoginModal
        open={loginOpen}
        onClose={() => setLoginOpen(false)}
        onSuccess={handleLoginSuccess}
      />
    </div>
  );
}
