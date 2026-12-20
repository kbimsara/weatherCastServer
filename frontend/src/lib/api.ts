import type {
  AlertsResponse,
  AuthLoginResponse,
  AuthMeResponse,
  DiscordNotifyResponse,
  District,
  DistrictsResponse,
  ForecastResponse,
  NearestDistrictResponse,
  NotificationSettingsResponse,
} from "./types";

export const API_BASE_URL =
  (process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:8000").replace(/\/+$/, "");

// ── Shared Request Helpers ──

async function requestJson<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers,
    cache: "no-store",
  });

  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.detail) {
        detail = String(body.detail);
      } else if (body?.message) {
        detail = String(body.message);
      }
    } catch {
      // ignore non-json error bodies
    }
    throw new Error(detail);
  }

  return (await res.json()) as T;
}

// ── Weather & Districts API ──

export function fetchDistricts(signal?: AbortSignal): Promise<DistrictsResponse> {
  return requestJson<DistrictsResponse>("/api/districts", { method: "GET", signal });
}

export function fetchForecast(
  districtSlug: string,
  signal?: AbortSignal
): Promise<ForecastResponse> {
  const qs = new URLSearchParams({ district: districtSlug });
  return requestJson<ForecastResponse>(`/api/forecast?${qs.toString()}`, {
    method: "GET",
    signal,
  });
}

export function fetchAlerts(signal?: AbortSignal): Promise<AlertsResponse> {
  return requestJson<AlertsResponse>("/api/alerts", { method: "GET", signal });
}

export function fetchNearestDistrict(
  lat: number,
  lon: number,
  signal?: AbortSignal
): Promise<NearestDistrictResponse> {
  const qs = new URLSearchParams({
    lat: lat.toFixed(6),
    lon: lon.toFixed(6),
  });
  return requestJson<NearestDistrictResponse>(`/api/districts/nearest?${qs.toString()}`, {
    method: "GET",
    signal,
  });
}

/**
 * Client-side Haversine fallback when the backend nearest-district endpoint is unreachable.
 */
export function findNearestDistrictLocal(
  lat: number,
  lon: number,
  districts: District[]
): NearestDistrictResponse {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const earthRadiusKm = 6371;

  let best = districts[0];
  let minDistanceKm = Number.POSITIVE_INFINITY;

  for (const d of districts) {
    const dLat = toRad(d.latitude - lat);
    const dLon = toRad(d.longitude - lon);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat)) * Math.cos(toRad(d.latitude)) * Math.sin(dLon / 2) ** 2;
    const distance = 2 * earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(a)));
    if (distance < minDistanceKm) {
      minDistanceKm = distance;
      best = d;
    }
  }

  return {
    district: best,
    distance_km: Number(minDistanceKm.toFixed(1)),
  };
}

// ── Auth & Discord Notifications API ──

export function loginUser(
  username: string,
  password: string
): Promise<AuthLoginResponse> {
  return requestJson<AuthLoginResponse>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export function fetchCurrentUser(
  token: string,
  signal?: AbortSignal
): Promise<AuthMeResponse> {
  return requestJson<AuthMeResponse>("/api/auth/me", {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
}

export function sendDiscordTest(
  token: string,
  webhookUrl?: string
): Promise<DiscordNotifyResponse> {
  const trimmed = webhookUrl?.trim();
  return requestJson<DiscordNotifyResponse>("/api/notifications/discord/test", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(trimmed ? { webhook_url: trimmed } : {}),
  });
}

export function sendDiscordForecast(
  token: string,
  districtSlug: string,
  webhookUrl?: string
): Promise<DiscordNotifyResponse> {
  const trimmed = webhookUrl?.trim();
  return requestJson<DiscordNotifyResponse>("/api/notifications/discord/forecast", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      district: districtSlug,
      ...(trimmed ? { webhook_url: trimmed } : {}),
    }),
  });
}

export function sendDiscordNextHour(
  token: string,
  districtSlug: string,
  webhookUrl?: string
): Promise<DiscordNotifyResponse> {
  const trimmed = webhookUrl?.trim();
  return requestJson<DiscordNotifyResponse>("/api/notifications/discord/next-hour", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      district: districtSlug,
      ...(trimmed ? { webhook_url: trimmed } : {}),
    }),
  });
}

export function fetchNotificationSettings(
  token: string,
  signal?: AbortSignal
): Promise<NotificationSettingsResponse> {
  return requestJson<NotificationSettingsResponse>("/api/notifications/settings", {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
}

export function saveNotificationSettings(
  token: string,
  payload: {
    district_slug: string;
    hourly_enabled: boolean;
    webhook_url?: string;
    send_now?: boolean;
  }
): Promise<NotificationSettingsResponse> {
  const trimmed = payload.webhook_url?.trim();
  return requestJson<NotificationSettingsResponse>("/api/notifications/settings", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      district_slug: payload.district_slug,
      hourly_enabled: payload.hourly_enabled,
      send_now: Boolean(payload.send_now),
      ...(trimmed ? { webhook_url: trimmed } : {}),
    }),
  });
}
