from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


def _parse_origins(raw: str | None) -> list[str]:
    if not raw:
        return ["http://localhost:3000", "http://127.0.0.1:3000"]
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


def _data_dir() -> Path:
    return Path(os.getenv("DATA_DIR", str(BASE_DIR / "data")))


def _parse_bool(raw: str | None, default: bool = False) -> bool:
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    app_name: str = "Sri Lanka 24-Hour Weather AI"
    app_version: str = "1.0.0"
    timezone: str = "Asia/Colombo"

    redis_url: str = field(
        default_factory=lambda: os.getenv("REDIS_URL", "redis://localhost:6379/0")
    )
    redis_password: str | None = field(
        default_factory=lambda: os.getenv("REDIS_PASSWORD") or None
    )

    database_url: str | None = field(
        default_factory=lambda: os.getenv("DATABASE_URL") or None
    )
    database_url_unpooled: str | None = field(
        default_factory=lambda: os.getenv("DATABASE_URL_UNPOOLED") or None
    )

    mongodb_uri: str | None = field(
        default_factory=lambda: os.getenv("MONGODB_URI") or None
    )
    mongodb_db: str = field(
        default_factory=lambda: os.getenv("MONGODB_DB", "weathercast").strip() or "weathercast"
    )
    mongodb_sync_history: bool = field(
        default_factory=lambda: _parse_bool(os.getenv("MONGODB_SYNC_HISTORY"), default=True)
    )

    allowed_origins: list[str] = field(
        default_factory=lambda: _parse_origins(os.getenv("ALLOWED_ORIGINS"))
    )

    forecast_cache_ttl_seconds: int = field(
        default_factory=lambda: int(os.getenv("FORECAST_CACHE_TTL_SECONDS", "1200"))
    )
    alerts_cache_ttl_seconds: int = field(
        default_factory=lambda: int(os.getenv("ALERTS_CACHE_TTL_SECONDS", "900"))
    )
    neon_cache_ttl_seconds: int = field(
        default_factory=lambda: int(os.getenv("NEON_CACHE_TTL_SECONDS", "3600"))
    )
    sync_interval_seconds: int = field(
        default_factory=lambda: int(os.getenv("SYNC_INTERVAL_SECONDS", "3600"))
    )

    model_path: Path = field(
        default_factory=lambda: Path(
            os.getenv("MODEL_PATH", str(BASE_DIR / "models" / "weather_model.joblib"))
        )
    )

    # ── Persistent Data & Weekly Retraining ─────────────────────────────────
    data_dir: Path = field(default_factory=_data_dir)
    weather_data_path: Path = field(
        default_factory=lambda: Path(
            os.getenv("WEATHER_DATA_PATH", str(_data_dir() / "weather_history.json"))
        )
    )
    training_history_path: Path = field(
        default_factory=lambda: Path(
            os.getenv("TRAINING_HISTORY_PATH", str(_data_dir() / "training_history.json"))
        )
    )
    retrain_state_path: Path = field(
        default_factory=lambda: Path(
            os.getenv("RETRAIN_STATE_PATH", str(_data_dir() / "retrain_state.json"))
        )
    )
    max_history_days: int = field(
        default_factory=lambda: max(30, int(os.getenv("MAX_HISTORY_DAYS", "1095")))
    )
    weekly_retrain_enabled: bool = field(
        default_factory=lambda: _parse_bool(os.getenv("WEEKLY_RETRAIN_ENABLED"), default=True)
    )
    weekly_retrain_interval_days: int = field(
        default_factory=lambda: max(1, int(os.getenv("WEEKLY_RETRAIN_INTERVAL_DAYS", "7")))
    )

    open_meteo_forecast_url: str = "https://api.open-meteo.com/v1/forecast"
    open_meteo_archive_url: str = "https://archive-api.open-meteo.com/v1/archive"
    met_dept_rss_url: str = "https://was.meteo.gov.lk/cap/rss.xml"
    http_timeout_seconds: float = field(
        default_factory=lambda: float(os.getenv("HTTP_TIMEOUT_SECONDS", "15.0"))
    )

    # ── Authentication & Notifications ──────────────────────────────────────
    admin_username: str = field(
        default_factory=lambda: os.getenv("ADMIN_USERNAME", "admin")
    )
    admin_password: str = field(
        default_factory=lambda: os.getenv("ADMIN_PASSWORD", "change_me_admin_password")
    )
    auth_secret: str = field(
        default_factory=lambda: os.getenv("AUTH_SECRET", "dev-insecure-auth-secret-change-in-prod")
    )
    auth_token_ttl_seconds: int = field(
        default_factory=lambda: int(os.getenv("AUTH_TOKEN_TTL_SECONDS", "86400"))
    )
    discord_webhook_url: str | None = field(
        default_factory=lambda: os.getenv("DISCORD_WEBHOOK_URL") or None
    )


settings = Settings()
