from __future__ import annotations

import argparse
import errno
import json
import logging
import os
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from app.cache import _build_redis_url
from app.config import settings
from app.districts import DISTRICTS
from app.mongo_db import sync_weather_history_sync, upsert_retrain_state_sync
from app.train import FAST_TRAINING_DISTRICTS, train_model
from app.weather_data_store import (
    DEFAULT_DAYS_BACK,
    FAST_DAYS_BACK,
    atomic_write_json,
    load_weather_store,
    update_weather_store,
)

try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)
logger = logging.getLogger("app.weekly_retrain")

# ── Concurrency & Defaults ──

_retrain_lock = threading.Lock()
FORECAST_CACHE_PREFIX = "forecast:v1:"
LOCK_FILENAME = ".retrain.lock"


class RetrainAlreadyRunningError(RuntimeError):
    """Raised when a weekly retrain cycle is triggered while another is active."""


def _resolve_lock_path(lock_path: Path | str | None = None) -> Path:
    if lock_path is not None:
        return Path(lock_path)
    return settings.data_dir / LOCK_FILENAME


def _is_flock_contention(exc: OSError) -> bool:
    return isinstance(exc, BlockingIOError) or exc.errno in {errno.EAGAIN, errno.EACCES}


def _acquire_retrain_locks(lock_path: Path | str | None = None) -> Any | None:
    if not _retrain_lock.acquire(blocking=False):
        raise RetrainAlreadyRunningError("A weekly retrain cycle is already running")

    if fcntl is None:
        return None

    target_lock_path = _resolve_lock_path(lock_path)
    fh: Any | None = None
    try:
        target_lock_path.parent.mkdir(parents=True, exist_ok=True)
        fh = target_lock_path.open("a+", encoding="utf-8")
        try:
            os.chmod(target_lock_path, 0o644)
        except OSError:
            pass
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fh
    except OSError as exc:
        if fh is not None:
            try:
                fh.close()
            except OSError:
                pass
        _retrain_lock.release()
        if _is_flock_contention(exc):
            raise RetrainAlreadyRunningError(
                "Another process holds the weekly retrain lock"
            ) from exc
        raise
    except Exception:
        if fh is not None:
            try:
                fh.close()
            except OSError:
                pass
        _retrain_lock.release()
        raise


def _release_retrain_locks(lock_handle: Any | None) -> None:
    if lock_handle is not None:
        if fcntl is not None:
            try:
                fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        try:
            lock_handle.close()
        except OSError:
            pass
    if _retrain_lock.locked():
        _retrain_lock.release()


def is_retrain_running(lock_path: Path | str | None = None) -> bool:
    """Return True if this process or another process currently holds the retrain lock."""
    if _retrain_lock.locked():
        return True
    if fcntl is None:
        return False

    target_lock_path = _resolve_lock_path(lock_path)
    if not target_lock_path.exists():
        return False

    try:
        with target_lock_path.open("a+", encoding="utf-8") as fh:
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                if _is_flock_contention(exc):
                    return True
                return False
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            return False
    except OSError:
        return False


# ── State Persistence ──

def _default_retrain_state() -> dict[str, Any]:
    return {
        "last_run_at": None,
        "last_success_at": None,
        "next_run_at": None,
        "status": "never_run",
        "last_error": None,
        "last_result": None,
    }


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def load_retrain_state(state_path: Path | str | None = None) -> dict[str, Any]:
    target_path = Path(state_path) if state_path is not None else settings.retrain_state_path
    if not target_path.exists():
        return _default_retrain_state()
    try:
        with target_path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            return _default_retrain_state()
        state = _default_retrain_state()
        state.update(data)
        return state
    except (OSError, ValueError) as exc:
        logger.warning("Failed to load retrain state from %s: %s", target_path, exc)
        return _default_retrain_state()


def _save_retrain_state(state: dict[str, Any], state_path: Path | str | None = None) -> None:
    target_path = Path(state_path) if state_path is not None else settings.retrain_state_path
    atomic_write_json(target_path, state, indent=2)


def is_retrain_due(
    state: dict[str, Any] | None = None,
    now: datetime | None = None,
    interval_days: int | None = None,
) -> bool:
    """Return True if never succeeded, last run errored, or `next_run_at` has elapsed."""
    current_state = state if state is not None else load_retrain_state()
    if current_state.get("status") == "error":
        return True

    current_now = (
        now.astimezone(timezone.utc)
        if now is not None and now.tzinfo
        else (now.replace(tzinfo=timezone.utc) if now is not None else datetime.now(timezone.utc))
    )

    next_run_dt = _parse_iso_utc(current_state.get("next_run_at"))
    if next_run_dt is not None:
        return current_now >= next_run_dt

    last_success_dt = _parse_iso_utc(current_state.get("last_success_at"))
    if last_success_dt is None:
        return True

    resolved_interval = settings.weekly_retrain_interval_days if interval_days is None else max(1, interval_days)
    return current_now >= (last_success_dt + timedelta(days=resolved_interval))


# ── Cache Invalidation ──

def _connect_sync_redis_client() -> Any | None:
    if not settings.redis_url:
        return None
    try:
        import redis as sync_redis

        url = _build_redis_url(settings.redis_url, settings.redis_password)
        client = sync_redis.Redis.from_url(
            url,
            socket_connect_timeout=3,
            socket_timeout=3,
            decode_responses=True,
        )
        client.ping()
        return client
    except Exception as exc:
        logger.warning("Redis unavailable for CLI cache invalidation; continuing without it: %s", exc)
        return None


def _invalidate_sync_redis_cache(redis_client: Any, prefix: str = FORECAST_CACHE_PREFIX) -> int:
    if redis_client is None:
        return 0
    deleted = 0
    batch: list[Any] = []
    try:
        for key in redis_client.scan_iter(match=f"{prefix}*", count=100):
            batch.append(key)
            if len(batch) >= 100:
                deleted += int(redis_client.delete(*batch))
                batch.clear()
        if batch:
            deleted += int(redis_client.delete(*batch))
        logger.info("Invalidated %d cached forecast keys (%s*)", deleted, prefix)
        return deleted
    except Exception as exc:
        logger.warning("Redis cache invalidation failed during retrain cycle: %s", exc)
        return deleted


# ── Weekly Retrain Cycle ──

def _summarize_bundle(bundle: dict[str, object]) -> dict[str, Any]:
    return {
        "model_name": bundle.get("model_name"),
        "trained_at": bundle.get("trained_at"),
        "promoted": bool(bundle.get("promoted")),
        "promotion_reason": bundle.get("promotion_reason"),
        "mae": bundle.get("mae"),
        "rmse": bundle.get("rmse"),
        "baseline_mae": bundle.get("baseline_mae"),
        "baseline_rmse": bundle.get("baseline_rmse"),
        "champion_mae": bundle.get("champion_mae"),
        "champion_rmse": bundle.get("champion_rmse"),
        "mae_improvement_pct": bundle.get("mae_improvement_pct"),
        "rmse_improvement_pct": bundle.get("rmse_improvement_pct"),
        "sample_count": bundle.get("sample_count"),
        "json_records": bundle.get("json_records"),
        "json_path": bundle.get("json_path"),
        "districts_used": bundle.get("districts_used"),
        "date_range": bundle.get("date_range"),
        "feature_count": len(bundle["feature_columns"]) if isinstance(bundle.get("feature_columns"), list) else None,
        "days_back": bundle.get("days_back"),
    }


def run_weekly_retrain_cycle(
    fast: bool = False,
    skip_fetch: bool = False,
    force_promote: bool = False,
    days_back: int | None = None,
    json_path: Path | str | None = None,
    redis_client: Any = None,
    state_path: Path | str | None = None,
    model_path: Path | str | None = None,
    training_history_path: Path | str | None = None,
    lock_path: Path | str | None = None,
) -> dict[str, Any]:
    """
    Execute one end-to-end weekly retrain cycle:
    lock -> update JSON store -> train strictly from JSON -> invalidate cache -> persist state.
    """
    lock_handle = _acquire_retrain_locks(lock_path)

    started_at = datetime.now(timezone.utc)
    previous_state = load_retrain_state(state_path)
    target_json_path = Path(json_path) if json_path is not None else settings.weather_data_path
    effective_days_back = (
        days_back
        if days_back is not None
        else (FAST_DAYS_BACK if fast else DEFAULT_DAYS_BACK)
    )
    target_slugs = FAST_TRAINING_DISTRICTS if fast else tuple(d.slug for d in DISTRICTS)

    try:
        updated_store: dict[str, Any] | None = None
        if not skip_fetch:
            logger.info(
                "Weekly retrain step 1/3: updating JSON store at %s (days_back=%d, districts=%d)",
                target_json_path,
                effective_days_back,
                len(target_slugs),
            )
            updated_store = update_weather_store(
                json_path=target_json_path,
                target_slugs=target_slugs,
                days_back=effective_days_back,
            )
        else:
            logger.info("Weekly retrain step 1/3: skipping fetch (--skip-fetch)")

        logger.info("Weekly retrain step 2/3: training model strictly from JSON store")
        bundle = train_model(
            days_back=effective_days_back,
            fast=fast,
            skip_fetch=True,
            json_path=target_json_path,
            force_promote=force_promote,
            model_path=model_path,
            training_history_path=training_history_path,
        )
        summary = _summarize_bundle(bundle)

        cache_invalidated = 0
        if summary["promoted"] and redis_client is not None:
            logger.info("Weekly retrain step 3/3: invalidating Redis forecast cache")
            cache_invalidated = _invalidate_sync_redis_cache(redis_client)

        finished_at = datetime.now(timezone.utc)
        next_run_at = finished_at + timedelta(days=settings.weekly_retrain_interval_days)
        new_state: dict[str, Any] = {
            "last_run_at": finished_at.isoformat(),
            "last_success_at": finished_at.isoformat(),
            "next_run_at": next_run_at.isoformat(),
            "status": "promoted" if summary["promoted"] else "rejected",
            "last_error": None,
            "last_result": summary,
        }
        _save_retrain_state(new_state, state_path)

        mongo_sync: dict[str, Any] | None = None
        if settings.mongodb_uri:
            try:
                upsert_retrain_state_sync(new_state)
            except Exception as exc:
                logger.warning("Could not sync retrain state to MongoDB Atlas: %s", exc)

            if settings.mongodb_sync_history:
                try:
                    store_to_sync = (
                        updated_store
                        if updated_store is not None
                        else load_weather_store(target_json_path)
                    )
                    if store_to_sync.get("districts"):
                        mongo_sync = sync_weather_history_sync(
                            store_to_sync,
                            max_history_days=settings.max_history_days,
                        )
                except Exception as exc:
                    logger.warning("Could not sync weather history to MongoDB Atlas: %s", exc)

        return {
            "status": new_state["status"],
            "started_at": started_at.isoformat(),
            "finished_at": finished_at.isoformat(),
            "cache_invalidated": cache_invalidated,
            "mongo_sync": mongo_sync,
            "state": new_state,
            "result": summary,
        }
    except Exception as exc:
        failed_at = datetime.now(timezone.utc)
        error_state: dict[str, Any] = {
            "last_run_at": failed_at.isoformat(),
            "last_success_at": previous_state.get("last_success_at"),
            "next_run_at": previous_state.get("next_run_at"),
            "status": "error",
            "last_error": str(exc),
            "last_result": previous_state.get("last_result"),
        }
        try:
            _save_retrain_state(error_state, state_path)
        except Exception as state_exc:
            logger.warning("Could not persist error state: %s", state_exc)
        if settings.mongodb_uri:
            try:
                upsert_retrain_state_sync(error_state)
            except Exception as mongo_exc:
                logger.warning("Could not sync error retrain state to MongoDB Atlas: %s", mongo_exc)
        logger.exception("Weekly retrain cycle failed: %s", exc)
        raise
    finally:
        _release_retrain_locks(lock_handle)


# ── CLI Entrypoint ──

def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run the weekly JSON-backed weather model retrain cycle.",
    )
    parser.add_argument("--fast", action="store_true", help="Use fast subset (90 days, 6 districts).")
    parser.add_argument(
        "--skip-fetch",
        action="store_true",
        help="Skip Open-Meteo incremental update and train from existing JSON store.",
    )
    parser.add_argument(
        "--force-promote",
        action="store_true",
        help="Promote challenger regardless of champion/challenger gate.",
    )
    parser.add_argument("--days-back", type=int, default=None, help="Override historical days window.")
    parser.add_argument("--json-path", type=str, default=None, help="Override weather history JSON path.")
    return parser.parse_args(argv)


if __name__ == "__main__":
    args = _parse_args()
    redis_client = _connect_sync_redis_client()
    try:
        outcome = run_weekly_retrain_cycle(
            fast=args.fast,
            skip_fetch=args.skip_fetch,
            force_promote=args.force_promote,
            days_back=args.days_back,
            json_path=args.json_path,
            redis_client=redis_client,
        )
        print(json.dumps(outcome["result"], indent=2))
    finally:
        if redis_client is not None:
            try:
                redis_client.close()
            except Exception:
                pass
