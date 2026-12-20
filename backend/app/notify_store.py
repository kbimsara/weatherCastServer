from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from app.cache import redis_cache
from app.config import settings
from app.districts import DEFAULT_DISTRICT_SLUG, get_district

logger = logging.getLogger(__name__)

REDIS_SETTINGS_KEY = "notify:v1:settings"
SETTINGS_FILE = settings.model_path.parent / "notify_settings.json"


def _default_settings() -> dict[str, Any]:
    return {
        "district_slug": DEFAULT_DISTRICT_SLUG,
        "hourly_enabled": False,
        "webhook_url": None,
        "last_hourly_sent_at": None,
        "updated_by": None,
        "updated_at": None,
    }


def _read_file_settings() -> dict[str, Any] | None:
    if not SETTINGS_FILE.exists():
        return None
    try:
        data = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {**_default_settings(), **data}
    except Exception as exc:
        logger.warning("Failed to read %s: %s", SETTINGS_FILE, exc)
    return None


def _write_file_settings(data: dict[str, Any]) -> None:
    try:
        SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
        SETTINGS_FILE.write_text(
            json.dumps(data, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
    except Exception as exc:
        logger.warning("Failed to write %s: %s", SETTINGS_FILE, exc)


async def get_notification_settings() -> dict[str, Any]:
    cached = await redis_cache.get_json(REDIS_SETTINGS_KEY)
    if isinstance(cached, dict):
        return {**_default_settings(), **cached}

    file_data = _read_file_settings()
    if file_data is not None:
        await redis_cache.set_json(REDIS_SETTINGS_KEY, file_data, ttl_seconds=86400 * 30)
        return file_data

    return _default_settings()


async def save_notification_settings(
    district_slug: str,
    hourly_enabled: bool,
    updated_by: str,
    webhook_url: str | None = None,
) -> dict[str, Any]:
    district = get_district(district_slug)
    if district is None:
        raise KeyError(f"Unsupported district: {district_slug}")

    current = await get_notification_settings()
    clean_webhook = webhook_url.strip() if webhook_url and webhook_url.strip() else current.get("webhook_url")
    if webhook_url == "":
        clean_webhook = None

    updated = {
        **current,
        "district_slug": district.slug,
        "hourly_enabled": bool(hourly_enabled),
        "webhook_url": clean_webhook,
        "updated_by": updated_by,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    _write_file_settings(updated)
    await redis_cache.set_json(REDIS_SETTINGS_KEY, updated, ttl_seconds=86400 * 30)
    return updated


async def mark_hourly_sent() -> None:
    current = await get_notification_settings()
    current["last_hourly_sent_at"] = datetime.now(timezone.utc).isoformat()
    _write_file_settings(current)
    await redis_cache.set_json(REDIS_SETTINGS_KEY, current, ttl_seconds=86400 * 30)


def public_notification_settings(raw: dict[str, Any]) -> dict[str, Any]:
    return {
        "district_slug": raw.get("district_slug", DEFAULT_DISTRICT_SLUG),
        "hourly_enabled": bool(raw.get("hourly_enabled", False)),
        "has_webhook_override": bool(raw.get("webhook_url")),
        "has_server_webhook": bool(settings.discord_webhook_url),
        "last_hourly_sent_at": raw.get("last_hourly_sent_at"),
        "updated_by": raw.get("updated_by"),
        "updated_at": raw.get("updated_at"),
    }
