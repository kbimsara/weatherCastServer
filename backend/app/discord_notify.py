from __future__ import annotations

from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

import httpx

from app.config import settings
from app.services import get_forecast_for_district, get_weather_alerts

# ── Webhook Validation & Delivery ───────────────────────────────────────────


def _resolve_webhook_url(override_url: str | None) -> str:
    candidate = (override_url or settings.discord_webhook_url or "").strip()
    if not candidate:
        raise ValueError(
            "Discord webhook URL is not configured. Provide webhook_url or set DISCORD_WEBHOOK_URL."
        )
    parsed = urlparse(candidate)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError("Invalid Discord webhook URL: must be a valid https:// URL.")
    return candidate


async def _post_discord_webhook(webhook_url: str, payload: dict[str, Any]) -> None:
    async with httpx.AsyncClient(timeout=settings.http_timeout_seconds) as client:
        resp = await client.post(webhook_url, json=payload)
        resp.raise_for_status()


# ── Notification Builders ───────────────────────────────────────────────────


async def send_test_notification(
    username: str,
    webhook_url: str | None = None,
) -> dict[str, Any]:
    target_url = _resolve_webhook_url(webhook_url)
    payload = {
        "username": "Sri Lanka Weather AI",
        "embeds": [
            {
                "title": "Weather AI Webhook Connected",
                "description": f"Test notification triggered by `{username}`.",
                "color": 0x0EA5E9,
                "fields": [
                    {"name": "Service", "value": settings.app_name, "inline": True},
                    {"name": "Timezone", "value": settings.timezone, "inline": True},
                ],
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
        ],
    }
    await _post_discord_webhook(target_url, payload)
    return {"status": "sent", "type": "test"}


async def send_forecast_notification(
    district_slug: str,
    username: str,
    webhook_url: str | None = None,
) -> dict[str, Any]:
    target_url = _resolve_webhook_url(webhook_url)
    forecast_payload, cache_source = await get_forecast_for_district(district_slug)
    alerts_payload, _ = await get_weather_alerts()

    district = forecast_payload["district"]
    summary = forecast_payload["summary"]
    alerts: list[dict[str, Any]] = alerts_payload.get("alerts", [])

    has_high = any(a.get("severity") == "high" for a in alerts)
    has_moderate = any(a.get("severity") == "moderate" for a in alerts)
    max_rain = summary.get("max_rain_probability", 0) or 0

    if has_high:
        embed_color = 0xEF4444
    elif has_moderate or max_rain >= 70:
        embed_color = 0xF59E0B
    else:
        embed_color = 0x0EA5E9

    cur_base = summary.get("current_temp_c")
    cur_ml = summary.get("current_ml_temp_c")
    cur_delta = (
        f"{round(cur_ml - cur_base, 2):+.2f}°C"
        if cur_base is not None and cur_ml is not None
        else "N/A"
    )

    if alerts:
        alert_lines = [
            f"• **[{str(a.get('severity', 'info')).upper()}]** {a.get('title', 'Advisory')}"
            for a in alerts[:3]
        ]
        if len(alerts) > 3:
            alert_lines.append(f"_+{len(alerts) - 3} more active advisories_")
        alerts_text = "\n".join(alert_lines)[:1000]
    else:
        alerts_text = "No active Sri Lanka Met Dept advisories."

    embed = {
        "title": f"24h Forecast — {district['name']} ({district['province']})",
        "description": (
            f"**Condition:** {summary.get('current_weather_label', 'Variable')} • "
            f"**Requested by:** `{username}`"
        ),
        "color": embed_color,
        "fields": [
            {
                "name": "Open-Meteo Baseline",
                "value": (
                    f"Now: **{cur_base}°C**\n"
                    f"High: {summary.get('high_temp_c')}°C | Low: {summary.get('low_temp_c')}°C"
                ),
                "inline": True,
            },
            {
                "name": "ML Calibrated (XGBoost)",
                "value": (
                    f"Now: **{cur_ml}°C**\n"
                    f"High: {summary.get('ml_high_temp_c')}°C | Low: {summary.get('ml_low_temp_c')}°C"
                ),
                "inline": True,
            },
            {
                "name": "Model Delta",
                "value": (
                    f"Current: **{cur_delta}**\n"
                    f"24h Mean |Δ|: {summary.get('mean_abs_delta_c')}°C"
                ),
                "inline": True,
            },
            {
                "name": "Rain, Wind & Humidity",
                "value": (
                    f"Max Rain Prob: **{max_rain}%** | Total: **{summary.get('total_precipitation_mm')} mm**\n"
                    f"Peak Wind: {summary.get('peak_wind_kmh')} km/h | Avg Humidity: {summary.get('avg_humidity')}%"
                ),
                "inline": False,
            },
            {
                "name": f"Met Dept Alerts ({len(alerts)})",
                "value": alerts_text,
                "inline": False,
            },
        ],
        "footer": {
            "text": f"Open-Meteo (CC BY 4.0) & Sri Lanka Met Dept • Cache: {cache_source}"
        },
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }

    await _post_discord_webhook(
        target_url,
        {
            "username": "Sri Lanka Weather AI",
            "embeds": [embed],
        },
    )
    return {
        "status": "sent",
        "type": "forecast",
        "district": district["slug"],
        "alerts_included": len(alerts),
    }


async def send_next_hour_notification(
    district_slug: str,
    username: str,
    webhook_url: str | None = None,
    is_scheduled: bool = False,
) -> dict[str, Any]:
    target_url = _resolve_webhook_url(webhook_url)
    forecast_payload, cache_source = await get_forecast_for_district(district_slug)
    alerts_payload, _ = await get_weather_alerts()

    district = forecast_payload["district"]
    hourly: list[dict[str, Any]] = forecast_payload.get("hourly", [])
    if not hourly:
        raise ValueError(f"No hourly forecast points available for {district_slug}")

    # Index 1 is the upcoming next hour; fall back to index 0 if only 1 point exists
    next_hr = hourly[1] if len(hourly) > 1 else hourly[0]
    alerts: list[dict[str, Any]] = alerts_payload.get("alerts", [])

    rain_prob = int(next_hr.get("precipitation_probability", 0) or 0)
    has_high = any(a.get("severity") == "high" for a in alerts)
    if has_high or rain_prob >= 75:
        embed_color = 0xEF4444
    elif rain_prob >= 40 or alerts:
        embed_color = 0xF59E0B
    else:
        embed_color = 0x10B981

    rain_outlook = (
        "High chance of rain"
        if rain_prob >= 70
        else "Moderate chance of showers"
        if rain_prob >= 40
        else "Low rain possibility"
    )
    trigger_label = "Hourly Auto-Update" if is_scheduled else f"Manual by `{username}`"

    embed = {
        "title": f"Next-Hour Weather Possibility — {district['name']} ({next_hr.get('hour_label', 'Next Hr')})",
        "description": (
            f"**Outlook:** {next_hr.get('weather_label', 'Variable')} ({rain_outlook}) • "
            f"**Trigger:** {trigger_label}"
        ),
        "color": embed_color,
        "fields": [
            {
                "name": "Next-Hour Temp",
                "value": (
                    f"Open-Meteo: **{next_hr.get('baseline_temp_c')}°C**\n"
                    f"XGBoost ML: **{next_hr.get('ml_temp_c')}°C** ({next_hr.get('delta_c', 0):+.2f}°C)"
                ),
                "inline": True,
            },
            {
                "name": "Rain Possibility",
                "value": (
                    f"Probability: **{rain_prob}%**\n"
                    f"Expected: **{next_hr.get('precipitation_mm', 0)} mm**"
                ),
                "inline": True,
            },
            {
                "name": "Wind & Humidity",
                "value": (
                    f"Wind: **{next_hr.get('wind_speed_kmh')} km/h**\n"
                    f"Humidity: **{next_hr.get('relative_humidity')}%**"
                ),
                "inline": True,
            },
        ],
        "footer": {
            "text": f"Asia/Colombo • Open-Meteo (CC BY 4.0) • Active Alerts: {len(alerts)} • Cache: {cache_source}"
        },
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }

    await _post_discord_webhook(
        target_url,
        {
            "username": "Sri Lanka Weather AI",
            "embeds": [embed],
        },
    )

    return {
        "status": "sent",
        "type": "next_hour",
        "district": district["slug"],
        "hour_label": next_hr.get("hour_label"),
        "rain_probability": rain_prob,
    }
