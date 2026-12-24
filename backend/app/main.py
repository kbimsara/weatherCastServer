from __future__ import annotations

import asyncio
import contextlib
import logging
from contextlib import asynccontextmanager
from typing import Any

from fastapi import Body, Depends, FastAPI, HTTPException, Query, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
import httpx
from pydantic import BaseModel

from app.auth import authenticate_user, create_access_token, get_current_user
from app.cache import redis_cache
from app.config import settings
from app.database import neon_db
from app.discord_notify import (
    send_forecast_notification,
    send_next_hour_notification,
    send_test_notification,
)
from app.districts import DEFAULT_DISTRICT_SLUG, list_districts
from app.ml_model import weather_ml_model
from app.mongo_db import mongo_db
from app.notify_store import (
    get_notification_settings,
    mark_hourly_sent,
    public_notification_settings,
    save_notification_settings,
)
from app.services import (
    find_nearest_district,
    get_forecast_for_district,
    get_last_sync_at,
    get_weather_alerts,
    run_hourly_sync_and_cleanup,
)
from app.train import load_training_history
from app.weather_data_store import get_weather_store_summary
from app.weekly_retrain import (
    FORECAST_CACHE_PREFIX,
    RetrainAlreadyRunningError,
    is_retrain_due,
    is_retrain_running,
    load_retrain_state,
    run_weekly_retrain_cycle,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)
logger = logging.getLogger(__name__)

# ── Background Schedulers ──

_retrain_async_lock = asyncio.Lock()
_retrain_background_tasks: set[asyncio.Task[Any]] = set()


def _on_background_retrain_done(task: asyncio.Task[Any]) -> None:
    _retrain_background_tasks.discard(task)
    if task.cancelled():
        return
    exc = task.exception()
    if exc is not None:
        logger.warning("Background ML retrain task exited with error: %s", exc)


async def _execute_retrain_holding_lock(
    *,
    fast: bool = False,
    skip_fetch: bool = False,
    force_promote: bool = False,
    days_back: int | None = None,
) -> dict[str, Any]:
    try:
        outcome = await asyncio.to_thread(
            run_weekly_retrain_cycle,
            fast=fast,
            skip_fetch=skip_fetch,
            force_promote=force_promote,
            days_back=days_back,
        )
        if outcome["result"].get("promoted"):
            invalidated = await redis_cache.delete_by_prefix(FORECAST_CACHE_PREFIX)
            outcome["cache_invalidated"] = invalidated
            weather_ml_model.load()
            logger.info("Promoted model reloaded and invalidated %d forecast cache keys", invalidated)
        return outcome
    except Exception as exc:
        logger.warning("Retrain execution failed: %s", exc)
        raise
    finally:
        _retrain_async_lock.release()


async def _run_retrain_and_invalidate(
    *,
    fast: bool = False,
    skip_fetch: bool = False,
    force_promote: bool = False,
    days_back: int | None = None,
) -> dict[str, Any]:
    if _retrain_async_lock.locked() or is_retrain_running():
        raise RetrainAlreadyRunningError("A weekly retrain cycle is already running")

    await _retrain_async_lock.acquire()
    return await _execute_retrain_holding_lock(
        fast=fast,
        skip_fetch=skip_fetch,
        force_promote=force_promote,
        days_back=days_back,
    )


async def _weekly_retrain_loop() -> None:
    await asyncio.sleep(30)
    while True:
        if settings.weekly_retrain_enabled and is_retrain_due():
            logger.info("Weekly retrain is due; starting background cycle")
            try:
                await _run_retrain_and_invalidate(
                    fast=False,
                    skip_fetch=False,
                    force_promote=False,
                )
            except RetrainAlreadyRunningError:
                logger.info("Skipping scheduled weekly retrain because another run is active")
            except Exception as exc:
                logger.warning("Scheduled weekly retrain failed: %s", exc)
        await asyncio.sleep(3600)


async def _background_sync_loop() -> None:
    # Brief delay on startup so the server accepts traffic immediately
    await asyncio.sleep(2)
    while True:
        await run_hourly_sync_and_cleanup()
        try:
            cfg = await get_notification_settings()
            if cfg.get("hourly_enabled"):
                await send_next_hour_notification(
                    district_slug=cfg.get("district_slug", DEFAULT_DISTRICT_SLUG),
                    username="hourly-scheduler",
                    webhook_url=cfg.get("webhook_url"),
                    is_scheduled=True,
                )
                await mark_hourly_sent()
                logger.info(
                    "Sent scheduled hourly next-hour notification for %s",
                    cfg.get("district_slug"),
                )
        except Exception as exc:
            logger.warning("Scheduled hourly Discord notification failed: %s", exc)
        await asyncio.sleep(max(300, settings.sync_interval_seconds))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    logger.info("Starting %s v%s", settings.app_name, settings.app_version)
    await redis_cache.connect(settings.redis_url, settings.redis_password)
    await neon_db.connect_and_init()
    await mongo_db.connect_and_init()
    weather_ml_model.load()

    sync_task = asyncio.create_task(_background_sync_loop())
    retrain_task = asyncio.create_task(_weekly_retrain_loop())
    try:
        yield
    finally:
        sync_task.cancel()
        retrain_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sync_task
        with contextlib.suppress(asyncio.CancelledError):
            await retrain_task
        await redis_cache.close()
        await neon_db.close()
        await mongo_db.close()
        logger.info("Shutdown complete")


app = FastAPI(
    title=settings.app_name,
    version=settings.app_version,
    description="24-hour district weather forecast API for Sri Lanka powered by Open-Meteo, XGBoost, Redis, and Neon Postgres.",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


class LoginRequest(BaseModel):
    username: str
    password: str


class DiscordTestRequest(BaseModel):
    webhook_url: str | None = None


class DiscordForecastRequest(BaseModel):
    district: str = DEFAULT_DISTRICT_SLUG
    webhook_url: str | None = None


class NotificationSettingsRequest(BaseModel):
    district_slug: str = DEFAULT_DISTRICT_SLUG
    hourly_enabled: bool = True
    webhook_url: str | None = None
    send_now: bool = False


class RetrainRequest(BaseModel):
    fast: bool = False
    skip_fetch: bool = False
    force_promote: bool = False
    background: bool = False


@app.get("/health")
async def health_check() -> dict[str, Any]:
    redis_status = await redis_cache.ping()
    neon_status = await neon_db.ping()
    mongo_status = await mongo_db.ping()
    latest_run = await neon_db.get_latest_model_run()
    if latest_run is None:
        latest_run = await mongo_db.get_latest_model_run()
    retrain_state = load_retrain_state()

    return {
        "status": "ok",
        "service": settings.app_name,
        "version": settings.app_version,
        "timezone": settings.timezone,
        "redis": redis_status,
        "neon": neon_status,
        "mongodb": mongo_status,
        "model": {
            **weather_ml_model.metadata,
            "latest_db_run": latest_run,
        },
        "weather_data_json": get_weather_store_summary(),
        "weekly_retrain": {
            "enabled": settings.weekly_retrain_enabled,
            "interval_days": settings.weekly_retrain_interval_days,
            "last_run_at": retrain_state.get("last_run_at"),
            "last_success_at": retrain_state.get("last_success_at"),
            "next_run_at": retrain_state.get("next_run_at"),
            "status": retrain_state.get("status"),
        },
        "last_sync_at": get_last_sync_at(),
    }


@app.get("/api/districts")
async def api_districts() -> dict[str, Any]:
    districts = list_districts()
    return {
        "default_district": DEFAULT_DISTRICT_SLUG,
        "count": len(districts),
        "districts": districts,
    }


@app.get("/api/forecast")
async def api_forecast(
    district: str = Query(
        default=DEFAULT_DISTRICT_SLUG,
        description="District slug, e.g. kalutara, colombo, kandy",
    ),
) -> dict[str, Any]:
    try:
        payload, _source = await get_forecast_for_district(district)
        return payload
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Failed to build forecast for %s", district)
        raise HTTPException(
            status_code=502,
            detail=f"Upstream weather provider error: {exc}",
        ) from exc


@app.get("/api/alerts")
async def api_alerts() -> dict[str, Any]:
    payload, _source = await get_weather_alerts()
    return payload


@app.get("/api/districts/nearest")
async def api_nearest_district(
    lat: float = Query(..., ge=-90.0, le=90.0, description="Latitude in decimal degrees"),
    lon: float = Query(..., ge=-180.0, le=180.0, description="Longitude in decimal degrees"),
) -> dict[str, Any]:
    return find_nearest_district(lat, lon)


@app.post("/api/auth/login")
async def api_auth_login(body: LoginRequest) -> dict[str, Any]:
    if not authenticate_user(body.username, body.password):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password",
        )
    token = create_access_token(body.username)
    return {
        "access_token": token,
        "token_type": "bearer",
        "username": body.username,
    }


@app.get("/api/auth/me")
async def api_auth_me(username: str = Depends(get_current_user)) -> dict[str, Any]:
    return {"username": username, "authenticated": True}


@app.post("/api/notifications/discord/test")
async def api_discord_test(
    body: DiscordTestRequest | None = Body(default=None),
    username: str = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await send_test_notification(
            username=username,
            webhook_url=body.webhook_url if body else None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except httpx.HTTPError as exc:
        logger.warning("Discord test webhook failed: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Discord webhook delivery failed: {exc}",
        ) from exc


@app.post("/api/notifications/discord/forecast")
async def api_discord_forecast(
    body: DiscordForecastRequest,
    username: str = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await send_forecast_notification(
            district_slug=body.district,
            username=username,
            webhook_url=body.webhook_url,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except httpx.HTTPError as exc:
        logger.warning("Discord forecast webhook failed for %s: %s", body.district, exc)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Discord webhook delivery failed: {exc}",
        ) from exc


@app.post("/api/notifications/discord/next-hour")
async def api_discord_next_hour(
    body: DiscordForecastRequest,
    username: str = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await send_next_hour_notification(
            district_slug=body.district,
            username=username,
            webhook_url=body.webhook_url,
            is_scheduled=False,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except httpx.HTTPError as exc:
        logger.warning("Discord next-hour webhook failed for %s: %s", body.district, exc)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Discord webhook delivery failed: {exc}",
        ) from exc


@app.get("/api/notifications/settings")
async def api_get_notification_settings(
    _username: str = Depends(get_current_user),
) -> dict[str, Any]:
    raw = await get_notification_settings()
    return public_notification_settings(raw)


@app.post("/api/notifications/settings")
async def api_save_notification_settings(
    body: NotificationSettingsRequest,
    username: str = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        saved = await save_notification_settings(
            district_slug=body.district_slug,
            hourly_enabled=body.hourly_enabled,
            updated_by=username,
            webhook_url=body.webhook_url,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    immediate_result: dict[str, Any] | None = None
    if body.send_now:
        try:
            immediate_result = await send_next_hour_notification(
                district_slug=saved["district_slug"],
                username=username,
                webhook_url=saved.get("webhook_url"),
                is_scheduled=False,
            )
            await mark_hourly_sent()
            saved = await get_notification_settings()
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Settings saved, but Discord delivery failed: {exc}",
            ) from exc

    return {
        **public_notification_settings(saved),
        "immediate_notification": immediate_result,
    }


# ── ML Admin Endpoints ──

@app.get("/api/ml/status")
async def api_ml_status(
    _username: str = Depends(get_current_user),
) -> dict[str, Any]:
    retrain_state = load_retrain_state()
    mongo_status = await mongo_db.ping()
    return {
        "model": weather_ml_model.metadata,
        "weather_data_json": get_weather_store_summary(),
        "mongodb": mongo_status,
        "retrain_state": retrain_state,
        "weekly_retrain": {
            "enabled": settings.weekly_retrain_enabled,
            "interval_days": settings.weekly_retrain_interval_days,
            "is_due": is_retrain_due(retrain_state),
            "running": is_retrain_running() or _retrain_async_lock.locked(),
        },
        "training_history": load_training_history(limit=20),
    }


@app.post("/api/ml/retrain")
async def api_ml_retrain(
    body: RetrainRequest | None = Body(default=None),
    username: str = Depends(get_current_user),
) -> Any:
    req = body or RetrainRequest()
    if _retrain_async_lock.locked() or is_retrain_running():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A retrain cycle is already running",
        )
    logger.info(
        "Manual ML retrain requested by %s (fast=%s, skip_fetch=%s, force_promote=%s, background=%s)",
        username,
        req.fast,
        req.skip_fetch,
        req.force_promote,
        req.background,
    )
    if req.background:
        await _retrain_async_lock.acquire()
        task = asyncio.create_task(
            _execute_retrain_holding_lock(
                fast=req.fast,
                skip_fetch=req.skip_fetch,
                force_promote=req.force_promote,
            )
        )
        _retrain_background_tasks.add(task)
        task.add_done_callback(_on_background_retrain_done)
        return JSONResponse(
            status_code=status.HTTP_202_ACCEPTED,
            content={"status": "started", "background": True},
        )

    try:
        return await _run_retrain_and_invalidate(
            fast=req.fast,
            skip_fetch=req.skip_fetch,
            force_promote=req.force_promote,
        )
    except RetrainAlreadyRunningError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(exc),
        ) from exc
    except Exception as exc:
        logger.exception("Manual ML retrain failed: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Retrain cycle failed: {exc}",
        ) from exc
