from __future__ import annotations

import asyncio
import logging
import math
import re
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import feedparser
import httpx
import pandas as pd

from app.cache import redis_cache
from app.config import settings
from app.database import neon_db
from app.districts import DEFAULT_DISTRICT_SLUG, DISTRICTS, District, get_district
from app.ml_model import weather_ml_model
from app.mongo_db import mongo_db

logger = logging.getLogger(__name__)
COLOMBO_TZ = ZoneInfo("Asia/Colombo")

WMO_WEATHER_LABELS: dict[int, str] = {
    0: "Clear Sky",
    1: "Mainly Clear",
    2: "Partly Cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Depositing Rime Fog",
    51: "Light Drizzle",
    53: "Moderate Drizzle",
    55: "Dense Drizzle",
    61: "Slight Rain",
    63: "Moderate Rain",
    65: "Heavy Rain",
    80: "Slight Rain Showers",
    81: "Moderate Rain Showers",
    82: "Violent Rain Showers",
    95: "Thunderstorm",
    96: "Thunderstorm with Hail",
    99: "Severe Thunderstorm",
}

_last_sync_at: str | None = None


def get_last_sync_at() -> str | None:
    return _last_sync_at


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    earth_radius_km = 6371.0
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (
        math.sin(d_lat / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lon / 2) ** 2
    )
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return earth_radius_km * c


def find_nearest_district(lat: float, lon: float) -> dict[str, Any]:
    """Snap a GPS coordinate pair to the closest configured Sri Lankan district."""
    nearest = min(
        DISTRICTS,
        key=lambda d: _haversine_km(lat, lon, d.latitude, d.longitude),
    )
    distance_km = round(_haversine_km(lat, lon, nearest.latitude, nearest.longitude), 2)
    return {
        "district": nearest.to_dict(),
        "distance_km": distance_km,
    }


def _strip_html(raw: str) -> str:
    clean = re.sub(r"<[^>]+>", " ", raw or "")
    return re.sub(r"\s+", " ", clean).strip()


def _infer_severity(title: str, summary: str) -> str:
    combined = f"{title} {summary}".lower()
    if any(k in combined for k in ("red", "severe", "cyclone", "extreme", "flood", "landslide")):
        return "high"
    if any(k in combined for k in ("amber", "orange", "heavy rain", "strong wind", "lightning", "advisory", "warning")):
        return "moderate"
    return "info"


async def _fetch_open_meteo_forecast(district: District) -> dict[str, Any]:
    params = {
        "latitude": district.latitude,
        "longitude": district.longitude,
        "hourly": ",".join(
            [
                "temperature_2m",
                "precipitation_probability",
                "precipitation",
                "relative_humidity_2m",
                "wind_speed_10m",
                "surface_pressure",
                "weather_code",
            ]
        ),
        "past_days": 3,
        "forecast_days": 2,
        "timezone": settings.timezone,
    }
    async with httpx.AsyncClient(timeout=settings.http_timeout_seconds) as client:
        resp = await client.get(settings.open_meteo_forecast_url, params=params)
        resp.raise_for_status()
        raw = resp.json()

    hourly = raw.get("hourly", {})
    times: list[str] = hourly.get("time", [])
    if not times:
        raise ValueError("Open-Meteo returned empty hourly series")

    df = pd.DataFrame(
        {
            "time": times,
            "temperature_2m": hourly.get("temperature_2m", []),
            "precipitation_probability": hourly.get("precipitation_probability", []),
            "precipitation": hourly.get("precipitation", []),
            "relative_humidity_2m": hourly.get("relative_humidity_2m", []),
            "wind_speed_10m": hourly.get("wind_speed_10m", []),
            "surface_pressure": hourly.get("surface_pressure", []),
            "weather_code": hourly.get("weather_code", []),
        }
    )

    # Locate the current Asia/Colombo hour and slice the next 24 hours
    now_colombo = datetime.now(COLOMBO_TZ).replace(minute=0, second=0, microsecond=0)
    now_str = now_colombo.strftime("%Y-%m-%dT%H:00")

    start_idx = 0
    for i, ts in enumerate(times):
        if ts >= now_str:
            start_idx = i
            break
    else:
        start_idx = max(0, len(times) - 24)

    end_idx = min(start_idx + 24, len(times))
    target_indices = list(range(start_idx, end_idx))

    ml_temps = weather_ml_model.predict_24h(
        full_hourly_df=df,
        target_indices=target_indices,
        latitude=district.latitude,
        longitude=district.longitude,
    )

    hourly_points: list[dict[str, Any]] = []
    for offset, idx in enumerate(target_indices):
        row = df.iloc[idx]
        baseline_temp = round(float(row["temperature_2m"]), 2)
        ml_temp = round(float(ml_temps[offset]), 2)
        delta_c = round(ml_temp - baseline_temp, 2)
        wmo_code = int(row["weather_code"]) if pd.notna(row["weather_code"]) else 0
        precip_prob = (
            int(round(float(row["precipitation_probability"])))
            if pd.notna(row["precipitation_probability"])
            else 0
        )
        precip_mm = round(float(row["precipitation"]), 2) if pd.notna(row["precipitation"]) else 0.0
        humidity = (
            int(round(float(row["relative_humidity_2m"])))
            if pd.notna(row["relative_humidity_2m"])
            else 0
        )
        wind_kmh = round(float(row["wind_speed_10m"]), 1) if pd.notna(row["wind_speed_10m"]) else 0.0
        pressure_hpa = (
            round(float(row["surface_pressure"]), 1) if pd.notna(row["surface_pressure"]) else 1010.0
        )

        hourly_points.append(
            {
                "time": str(row["time"]),
                "hour_label": str(row["time"])[11:16],
                "baseline_temp_c": baseline_temp,
                "ml_temp_c": ml_temp,
                "delta_c": delta_c,
                "precipitation_probability": precip_prob,
                "precipitation_mm": precip_mm,
                "relative_humidity": humidity,
                "wind_speed_kmh": wind_kmh,
                "surface_pressure_hpa": pressure_hpa,
                "weather_code": wmo_code,
                "weather_label": WMO_WEATHER_LABELS.get(wmo_code, "Variable"),
            }
        )

    temps = [p["baseline_temp_c"] for p in hourly_points]
    ml_vals = [p["ml_temp_c"] for p in hourly_points]
    deltas = [abs(p["delta_c"]) for p in hourly_points]

    summary = {
        "current_temp_c": hourly_points[0]["baseline_temp_c"] if hourly_points else None,
        "current_ml_temp_c": hourly_points[0]["ml_temp_c"] if hourly_points else None,
        "current_weather_code": hourly_points[0]["weather_code"] if hourly_points else 0,
        "current_weather_label": hourly_points[0]["weather_label"] if hourly_points else "Clear Sky",
        "high_temp_c": max(temps) if temps else None,
        "low_temp_c": min(temps) if temps else None,
        "ml_high_temp_c": max(ml_vals) if ml_vals else None,
        "ml_low_temp_c": min(ml_vals) if ml_vals else None,
        "max_rain_probability": max((p["precipitation_probability"] for p in hourly_points), default=0),
        "total_precipitation_mm": round(sum(p["precipitation_mm"] for p in hourly_points), 2),
        "peak_wind_kmh": max((p["wind_speed_kmh"] for p in hourly_points), default=0.0),
        "avg_humidity": (
            int(round(sum(p["relative_humidity"] for p in hourly_points) / len(hourly_points)))
            if hourly_points
            else 0
        ),
        "mean_abs_delta_c": round(sum(deltas) / len(deltas), 2) if deltas else 0.0,
    }

    return {
        "district": district.to_dict(),
        "timezone": settings.timezone,
        "generated_at": datetime.now(COLOMBO_TZ).isoformat(),
        "model": weather_ml_model.metadata,
        "summary": summary,
        "hourly": hourly_points,
        "attribution": {
            "weather_data": "Weather data by Open-Meteo.com (CC BY 4.0)",
            "weather_url": "https://open-meteo.com/",
            "alerts_source": "Sri Lanka Department of Meteorology",
            "alerts_url": "https://www.meteo.gov.lk/",
        },
    }


async def get_forecast_for_district(slug: str | None) -> tuple[dict[str, Any], str]:
    """
    Read-through cache: Redis -> Neon Postgres -> Open-Meteo live API.
    Uses a Redis lock to coalesce concurrent misses on the same district.
    """
    district = get_district(slug)
    if district is None:
        raise KeyError(f"Unsupported district: {slug}")

    cache_key = f"forecast:v1:{district.slug}"
    lock_key = f"lock:forecast:v1:{district.slug}"

    # 1. Redis hot cache
    cached = await redis_cache.get_json(cache_key)
    if cached is not None:
        cached["cache_source"] = "redis"
        return cached, "redis"

    # 2. Neon Postgres warm cache
    neon_payload = await neon_db.get_forecast_cache(district.slug)
    if neon_payload is not None:
        await redis_cache.set_json(
            cache_key,
            neon_payload,
            ttl_seconds=settings.forecast_cache_ttl_seconds,
        )
        neon_payload["cache_source"] = "neon"
        return neon_payload, "neon"

    # 2b. MongoDB Atlas warm cache
    mongo_payload = await mongo_db.get_forecast_cache(district.slug)
    if mongo_payload is not None:
        await redis_cache.set_json(
            cache_key,
            mongo_payload,
            ttl_seconds=settings.forecast_cache_ttl_seconds,
        )
        mongo_payload["cache_source"] = "mongodb"
        return mongo_payload, "mongodb"

    # 3. Request coalescing lock before hitting Open-Meteo
    acquired = await redis_cache.acquire_lock(lock_key, ttl_seconds=15)
    if not acquired:
        await asyncio.sleep(0.35)
        retry_cached = await redis_cache.get_json(cache_key)
        if retry_cached is not None:
            retry_cached["cache_source"] = "redis"
            return retry_cached, "redis"

    try:
        live_payload = await _fetch_open_meteo_forecast(district)
        expires_at = datetime.now(timezone.utc) + timedelta(
            seconds=settings.neon_cache_ttl_seconds
        )
        await neon_db.upsert_forecast_cache(district.slug, live_payload, expires_at)
        await mongo_db.upsert_forecast_cache(district.slug, live_payload, expires_at)
        await redis_cache.set_json(
            cache_key,
            live_payload,
            ttl_seconds=settings.forecast_cache_ttl_seconds,
        )
        live_payload["cache_source"] = "live"
        return live_payload, "live"
    finally:
        if acquired:
            await redis_cache.release_lock(lock_key)


async def _fetch_met_dept_alerts() -> dict[str, Any]:
    alerts: list[dict[str, Any]] = []
    fetch_error: str | None = None

    try:
        async with httpx.AsyncClient(
            timeout=settings.http_timeout_seconds,
            follow_redirects=True,
            headers={"User-Agent": "SriLankaWeatherAI/1.0 (+https://open-meteo.com/)"},
        ) as client:
            resp = await client.get(settings.met_dept_rss_url)
            resp.raise_for_status()
            feed = feedparser.parse(resp.text)

        for entry in feed.entries[:10]:
            title = _strip_html(getattr(entry, "title", "Weather Advisory"))
            summary = _strip_html(getattr(entry, "summary", "") or getattr(entry, "description", ""))
            link = getattr(entry, "link", settings.met_dept_rss_url)
            published = getattr(entry, "published", "") or getattr(entry, "updated", "")
            alerts.append(
                {
                    "id": getattr(entry, "id", link) or title,
                    "title": title,
                    "summary": summary[:400],
                    "link": link,
                    "published": published,
                    "severity": _infer_severity(title, summary),
                }
            )
    except Exception as exc:
        logger.warning("Failed to fetch Sri Lanka Met Dept RSS: %s", exc)
        fetch_error = str(exc)

    return {
        "source": "Sri Lanka Department of Meteorology",
        "feed_url": settings.met_dept_rss_url,
        "fetched_at": datetime.now(COLOMBO_TZ).isoformat(),
        "count": len(alerts),
        "alerts": alerts,
        "error": fetch_error,
    }


async def get_weather_alerts() -> tuple[dict[str, Any], str]:
    cache_key = "alerts:v1:met_dept_rss"
    lock_key = "lock:alerts:v1:met_dept_rss"

    cached = await redis_cache.get_json(cache_key)
    if cached is not None:
        cached["cache_source"] = "redis"
        return cached, "redis"

    neon_payload = await neon_db.get_alerts_cache("met_dept_rss")
    if neon_payload is not None:
        await redis_cache.set_json(
            cache_key,
            neon_payload,
            ttl_seconds=settings.alerts_cache_ttl_seconds,
        )
        neon_payload["cache_source"] = "neon"
        return neon_payload, "neon"

    mongo_payload = await mongo_db.get_alerts_cache("met_dept_rss")
    if mongo_payload is not None:
        await redis_cache.set_json(
            cache_key,
            mongo_payload,
            ttl_seconds=settings.alerts_cache_ttl_seconds,
        )
        mongo_payload["cache_source"] = "mongodb"
        return mongo_payload, "mongodb"

    acquired = await redis_cache.acquire_lock(lock_key, ttl_seconds=15)
    if not acquired:
        await asyncio.sleep(0.35)
        retry_cached = await redis_cache.get_json(cache_key)
        if retry_cached is not None:
            retry_cached["cache_source"] = "redis"
            return retry_cached, "redis"

    try:
        live_payload = await _fetch_met_dept_alerts()
        expires_at = datetime.now(timezone.utc) + timedelta(
            seconds=settings.alerts_cache_ttl_seconds
        )
        if live_payload.get("error") is None:
            await neon_db.upsert_alerts_cache(live_payload, expires_at, "met_dept_rss")
            await mongo_db.upsert_alerts_cache(live_payload, expires_at, "met_dept_rss")
            await redis_cache.set_json(
                cache_key,
                live_payload,
                ttl_seconds=settings.alerts_cache_ttl_seconds,
            )
        live_payload["cache_source"] = "live"
        return live_payload, "live"
    finally:
        if acquired:
            await redis_cache.release_lock(lock_key)


async def run_hourly_sync_and_cleanup() -> None:
    """Warm default districts + alerts and purge expired Neon rows."""
    global _last_sync_at
    try:
        removed = await neon_db.cleanup_expired_cache()
        if removed:
            logger.info("Cleaned up %d expired cache rows in Neon", removed)

        # Warm the primary districts so cold requests hit Redis immediately
        priority_slugs = [DEFAULT_DISTRICT_SLUG, "colombo", "kandy", "galle", "jaffna"]
        for slug in priority_slugs:
            try:
                await get_forecast_for_district(slug)
            except Exception as exc:
                logger.warning("Background forecast warm failed for %s: %s", slug, exc)

        await get_weather_alerts()
        _last_sync_at = datetime.now(COLOMBO_TZ).isoformat()
        logger.info(
            "Background sync completed for %d priority districts (total configured: %d)",
            len(priority_slugs),
            len(DISTRICTS),
        )
    except Exception as exc:
        logger.warning("Background sync encountered an error: %s", exc)
