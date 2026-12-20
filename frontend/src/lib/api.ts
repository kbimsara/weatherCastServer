import type { AlertsResponse, DistrictsResponse, ForecastResponse } from "./types";

export const API_BASE_URL =
  (process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:8000").replace(/\/+$/, "");

async function fetchJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: "GET",
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal,
  });

  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.detail) {
        detail = String(body.detail);
      }
    } catch {
      // ignore non-json error bodies
    }
    throw new Error(detail);
  }

  return (await res.json()) as T;
}

export function fetchDistricts(signal?: AbortSignal): Promise<DistrictsResponse> {
  return fetchJson<DistrictsResponse>("/api/districts", signal);
}

export function fetchForecast(
  districtSlug: string,
  signal?: AbortSignal
): Promise<ForecastResponse> {
  const qs = new URLSearchParams({ district: districtSlug });
  return fetchJson<ForecastResponse>(`/api/forecast?${qs.toString()}`, signal);
}

export function fetchAlerts(signal?: AbortSignal): Promise<AlertsResponse> {
  return fetchJson<AlertsResponse>("/api/alerts", signal);
}
