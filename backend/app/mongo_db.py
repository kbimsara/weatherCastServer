from __future__ import annotations

import logging
import re
import time
from datetime import date, datetime, timedelta, timezone
from typing import Any

from app.config import settings

logger = logging.getLogger(__name__)

# ── Constants & Redaction ──

RETRAIN_STATE_DOC_ID = "weekly_retrain"
BULK_BATCH_SIZE = 500
_URI_CRED_RE = re.compile(r"(mongodb(?:\+srv)?://)([^/@\s]+)@", re.IGNORECASE)

M0_CLIENT_OPTIONS: dict[str, Any] = {
    "maxPoolSize": 10,
    "minPoolSize": 0,
    "serverSelectionTimeoutMS": 5000,
    "connectTimeoutMS": 5000,
    "socketTimeoutMS": 15000,
    "retryWrites": True,
    "w": "majority",
    "appName": "weathercast-api",
}


def redact_mongo_error(exc: Exception | str, uri: str | None = None) -> str:
    """Strip credentials and raw connection URIs from error strings before logging or returning."""
    message = str(exc)
    if uri:
        message = message.replace(uri, "[REDACTED_MONGODB_URI]")
    message = _URI_CRED_RE.sub(r"\1***:***@", message)
    return message


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _build_daily_buckets(
    store: dict[str, Any],
    max_history_days: int = 1095,
) -> tuple[list[dict[str, Any]], str]:
    """Group district hourly records into compact daily docs for Atlas M0 (512 MB)."""
    districts = store.get("districts")
    if not isinstance(districts, dict):
        return [], date.today().isoformat()

    latest_day: date | None = None
    date_range = store.get("date_range")
    if isinstance(date_range, dict) and isinstance(date_range.get("end"), str):
        try:
            latest_day = date.fromisoformat(date_range["end"][:10])
        except ValueError:
            latest_day = None

    if latest_day is None:
        for entry in districts.values():
            if not isinstance(entry, dict):
                continue
            for rec in entry.get("records") or []:
                ts = rec.get("time") if isinstance(rec, dict) else None
                if isinstance(ts, str) and len(ts) >= 10:
                    try:
                        d = date.fromisoformat(ts[:10])
                    except ValueError:
                        continue
                    if latest_day is None or d > latest_day:
                        latest_day = d

    if latest_day is None:
        latest_day = date.today() - timedelta(days=2)

    retention_days = max(1, max_history_days)
    cutoff_str = (latest_day - timedelta(days=retention_days - 1)).isoformat()
    now_utc = datetime.now(timezone.utc)
    buckets: list[dict[str, Any]] = []

    for slug, entry in districts.items():
        if not isinstance(entry, dict):
            continue
        records = entry.get("records")
        if not isinstance(records, list) or not records:
            continue

        by_day: dict[str, list[dict[str, Any]]] = {}
        for rec in records:
            if not isinstance(rec, dict):
                continue
            ts = rec.get("time")
            if not isinstance(ts, str) or len(ts) < 10:
                continue
            day_str = ts[:10]
            if day_str < cutoff_str:
                continue
            by_day.setdefault(day_str, []).append(rec)

        name = str(entry.get("name", slug))
        lat = float(entry.get("latitude", 0.0))
        lon = float(entry.get("longitude", 0.0))
        for day_str in sorted(by_day):
            buckets.append(
                {
                    "district_slug": str(slug),
                    "name": name,
                    "latitude": lat,
                    "longitude": lon,
                    "date": day_str,
                    "records": by_day[day_str],
                    "updated_at": now_utc,
                }
            )

    return buckets, cutoff_str


# ── Async Motor Manager (FastAPI Runtime) ──

class MongoDatabase:
    """Async MongoDB Atlas M0 Free Tier manager with safe fallback when unconfigured."""

    def __init__(self) -> None:
        self._client: Any | None = None
        self._db: Any | None = None

    @property
    def is_configured(self) -> bool:
        return bool(settings.mongodb_uri)

    async def connect_and_init(self) -> None:
        if not settings.mongodb_uri:
            logger.info("MONGODB_URI not set; running without MongoDB Atlas persistence")
            return

        try:
            from motor.motor_asyncio import AsyncIOMotorClient

            self._client = AsyncIOMotorClient(settings.mongodb_uri, **M0_CLIENT_OPTIONS)
            self._db = self._client[settings.mongodb_db]
            await self._client.admin.command("ping")
            await self._ensure_indexes()
            logger.info("Connected to MongoDB Atlas database '%s'", settings.mongodb_db)
        except Exception as exc:
            logger.warning(
                "MongoDB Atlas unavailable at startup; continuing with fallback: %s",
                redact_mongo_error(exc, settings.mongodb_uri),
            )
            await self.close()

    async def _ensure_indexes(self) -> None:
        if self._db is None:
            return
        await self._db["forecast_cache"].create_index("district_slug", unique=True)
        await self._db["forecast_cache"].create_index("expires_at", expireAfterSeconds=0)
        await self._db["alerts_cache"].create_index("feed_key", unique=True)
        await self._db["alerts_cache"].create_index("expires_at", expireAfterSeconds=0)
        await self._db["model_runs"].create_index([("trained_at", -1)])
        await self._db["weather_history_daily"].create_index(
            [("district_slug", 1), ("date", 1)],
            unique=True,
        )
        await self._db["weather_history_daily"].create_index([("date", 1)])
        logger.info("Verified MongoDB Atlas indexes for '%s'", settings.mongodb_db)

    async def close(self) -> None:
        if self._client is not None:
            try:
                self._client.close()
            except Exception as exc:
                logger.warning(
                    "Error closing MongoDB client: %s",
                    redact_mongo_error(exc, settings.mongodb_uri),
                )
            finally:
                self._client = None
                self._db = None

    async def ping(self) -> dict[str, Any]:
        if not self.is_configured:
            return {
                "connected": False,
                "configured": False,
                "database": settings.mongodb_db,
                "latency_ms": None,
                "error": "MONGODB_URI not configured",
            }
        if self._client is None or self._db is None:
            return {
                "connected": False,
                "configured": True,
                "database": settings.mongodb_db,
                "latency_ms": None,
                "error": "client_not_initialized",
            }
        start = time.perf_counter()
        try:
            await self._client.admin.command("ping")
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            return {
                "connected": True,
                "configured": True,
                "database": settings.mongodb_db,
                "latency_ms": latency_ms,
                "error": None,
            }
        except Exception as exc:
            return {
                "connected": False,
                "configured": True,
                "database": settings.mongodb_db,
                "latency_ms": None,
                "error": redact_mongo_error(exc, settings.mongodb_uri),
            }

    async def get_forecast_cache(self, district_slug: str) -> dict[str, Any] | None:
        if self._db is None:
            return None
        try:
            now = datetime.now(timezone.utc)
            doc = await self._db["forecast_cache"].find_one(
                {"district_slug": district_slug, "expires_at": {"$gt": now}},
                {"_id": 0, "payload": 1},
            )
            payload = doc.get("payload") if isinstance(doc, dict) else None
            return dict(payload) if isinstance(payload, dict) else None
        except Exception as exc:
            logger.warning(
                "MongoDB get_forecast_cache failed for %s: %s",
                district_slug,
                redact_mongo_error(exc, settings.mongodb_uri),
            )
            return None

    async def upsert_forecast_cache(
        self,
        district_slug: str,
        payload: dict[str, Any],
        expires_at: datetime,
    ) -> None:
        if self._db is None:
            return
        try:
            now = datetime.now(timezone.utc)
            await self._db["forecast_cache"].update_one(
                {"district_slug": district_slug},
                {
                    "$set": {
                        "district_slug": district_slug,
                        "payload": payload,
                        "fetched_at": now,
                        "expires_at": _ensure_utc(expires_at),
                    }
                },
                upsert=True,
            )
        except Exception as exc:
            logger.warning(
                "MongoDB upsert_forecast_cache failed for %s: %s",
                district_slug,
                redact_mongo_error(exc, settings.mongodb_uri),
            )

    async def get_alerts_cache(self, feed_key: str = "met_dept_rss") -> dict[str, Any] | None:
        if self._db is None:
            return None
        try:
            now = datetime.now(timezone.utc)
            doc = await self._db["alerts_cache"].find_one(
                {"feed_key": feed_key, "expires_at": {"$gt": now}},
                {"_id": 0, "payload": 1},
            )
            payload = doc.get("payload") if isinstance(doc, dict) else None
            return dict(payload) if isinstance(payload, dict) else None
        except Exception as exc:
            logger.warning(
                "MongoDB get_alerts_cache failed: %s",
                redact_mongo_error(exc, settings.mongodb_uri),
            )
            return None

    async def upsert_alerts_cache(
        self,
        payload: dict[str, Any],
        expires_at: datetime,
        feed_key: str = "met_dept_rss",
    ) -> None:
        if self._db is None:
            return
        try:
            now = datetime.now(timezone.utc)
            await self._db["alerts_cache"].update_one(
                {"feed_key": feed_key},
                {
                    "$set": {
                        "feed_key": feed_key,
                        "payload": payload,
                        "fetched_at": now,
                        "expires_at": _ensure_utc(expires_at),
                    }
                },
                upsert=True,
            )
        except Exception as exc:
            logger.warning(
                "MongoDB upsert_alerts_cache failed: %s",
                redact_mongo_error(exc, settings.mongodb_uri),
            )

    async def record_model_run(
        self,
        model_name: str,
        mae: float,
        rmse: float,
        sample_count: int,
        districts_used: list[str],
        artifact_path: str,
        *,
        baseline_mae: float | None = None,
        baseline_rmse: float | None = None,
        feature_count: int | None = None,
        promoted: bool | None = None,
        promotion_reason: str | None = None,
        trained_at: datetime | None = None,
    ) -> None:
        if self._db is None:
            return
        try:
            doc: dict[str, Any] = {
                "model_name": model_name,
                "trained_at": _ensure_utc(trained_at) if trained_at is not None else datetime.now(timezone.utc),
                "mae": float(mae),
                "rmse": float(rmse),
                "sample_count": int(sample_count),
                "districts_used": list(districts_used),
                "artifact_path": artifact_path,
                "baseline_mae": float(baseline_mae) if baseline_mae is not None else None,
                "baseline_rmse": float(baseline_rmse) if baseline_rmse is not None else None,
                "feature_count": int(feature_count) if feature_count is not None else None,
                "promoted": bool(promoted) if promoted is not None else None,
                "promotion_reason": promotion_reason,
            }
            await self._db["model_runs"].insert_one(doc)
        except Exception as exc:
            logger.warning(
                "MongoDB record_model_run failed: %s",
                redact_mongo_error(exc, settings.mongodb_uri),
            )

    async def get_latest_model_run(self) -> dict[str, Any] | None:
        if self._db is None:
            return None
        try:
            doc = await self._db["model_runs"].find_one(
                {},
                {"_id": 0},
                sort=[("trained_at", -1)],
            )
            if not isinstance(doc, dict):
                return None
            trained_at = doc.get("trained_at")
            districts = doc.get("districts_used")
            return {
                "model_name": doc.get("model_name"),
                "trained_at": trained_at.isoformat() if isinstance(trained_at, datetime) else trained_at,
                "mae": round(float(doc["mae"]), 3) if doc.get("mae") is not None else None,
                "rmse": round(float(doc["rmse"]), 3) if doc.get("rmse") is not None else None,
                "sample_count": doc.get("sample_count"),
                "districts_used": (
                    districts
                    if isinstance(districts, list)
                    else (str(districts).split(",") if districts else [])
                ),
            }
        except Exception as exc:
            logger.warning(
                "MongoDB get_latest_model_run failed: %s",
                redact_mongo_error(exc, settings.mongodb_uri),
            )
            return None

    async def upsert_retrain_state(self, state: dict[str, Any]) -> None:
        if self._db is None:
            return
        try:
            payload = {k: v for k, v in state.items() if k != "_id"}
            payload["updated_at"] = datetime.now(timezone.utc)
            await self._db["retrain_state"].update_one(
                {"_id": RETRAIN_STATE_DOC_ID},
                {"$set": payload},
                upsert=True,
            )
        except Exception as exc:
            logger.warning(
                "MongoDB upsert_retrain_state failed: %s",
                redact_mongo_error(exc, settings.mongodb_uri),
            )

    async def get_retrain_state(self) -> dict[str, Any] | None:
        if self._db is None:
            return None
        try:
            doc = await self._db["retrain_state"].find_one(
                {"_id": RETRAIN_STATE_DOC_ID},
                {"_id": 0},
            )
            return dict(doc) if isinstance(doc, dict) else None
        except Exception as exc:
            logger.warning(
                "MongoDB get_retrain_state failed: %s",
                redact_mongo_error(exc, settings.mongodb_uri),
            )
            return None

    async def sync_weather_history_from_store(
        self,
        store: dict[str, Any],
        max_history_days: int = 1095,
    ) -> dict[str, Any]:
        """Upsert daily-bucketed weather docs into Atlas and prune beyond retention."""
        if self._db is None:
            return {"synced": False, "reason": "not_connected", "upserted": 0, "pruned": 0}
        try:
            from pymongo import UpdateOne

            buckets, cutoff_str = _build_daily_buckets(store, max_history_days=max_history_days)
            coll = self._db["weather_history_daily"]
            written = 0
            for start in range(0, len(buckets), BULK_BATCH_SIZE):
                chunk = buckets[start : start + BULK_BATCH_SIZE]
                ops = [
                    UpdateOne(
                        {"district_slug": doc["district_slug"], "date": doc["date"]},
                        {"$set": doc},
                        upsert=True,
                    )
                    for doc in chunk
                ]
                await coll.bulk_write(ops, ordered=False)
                written += len(chunk)

            delete_res = await coll.delete_many({"date": {"$lt": cutoff_str}})
            pruned = int(delete_res.deleted_count or 0)
            return {
                "synced": True,
                "buckets": written,
                "pruned": pruned,
                "cutoff_date": cutoff_str,
            }
        except Exception as exc:
            err = redact_mongo_error(exc, settings.mongodb_uri)
            logger.warning("MongoDB sync_weather_history_from_store failed: %s", err)
            return {"synced": False, "error": err, "buckets": 0, "pruned": 0}


# ── Sync PyMongo Helpers (CLI & Threadpool Safe) ──

def _create_sync_client() -> Any:
    from pymongo import MongoClient

    opts = dict(M0_CLIENT_OPTIONS)
    opts["maxPoolSize"] = 2
    return MongoClient(settings.mongodb_uri, **opts)


def record_model_run_sync(
    model_name: str,
    mae: float,
    rmse: float,
    sample_count: int,
    districts_used: list[str],
    artifact_path: str,
    *,
    baseline_mae: float | None = None,
    baseline_rmse: float | None = None,
    feature_count: int | None = None,
    promoted: bool | None = None,
    promotion_reason: str | None = None,
    trained_at: datetime | None = None,
) -> bool:
    if not settings.mongodb_uri:
        return False
    client: Any | None = None
    try:
        client = _create_sync_client()
        db = client[settings.mongodb_db]
        db["model_runs"].create_index([("trained_at", -1)])
        db["model_runs"].insert_one(
            {
                "model_name": model_name,
                "trained_at": _ensure_utc(trained_at) if trained_at is not None else datetime.now(timezone.utc),
                "mae": float(mae),
                "rmse": float(rmse),
                "sample_count": int(sample_count),
                "districts_used": list(districts_used),
                "artifact_path": artifact_path,
                "baseline_mae": float(baseline_mae) if baseline_mae is not None else None,
                "baseline_rmse": float(baseline_rmse) if baseline_rmse is not None else None,
                "feature_count": int(feature_count) if feature_count is not None else None,
                "promoted": bool(promoted) if promoted is not None else None,
                "promotion_reason": promotion_reason,
            }
        )
        return True
    except Exception as exc:
        logger.warning(
            "MongoDB record_model_run_sync failed: %s",
            redact_mongo_error(exc, settings.mongodb_uri),
        )
        return False
    finally:
        if client is not None:
            try:
                client.close()
            except Exception:
                pass


def upsert_retrain_state_sync(state: dict[str, Any]) -> bool:
    if not settings.mongodb_uri:
        return False
    client: Any | None = None
    try:
        client = _create_sync_client()
        db = client[settings.mongodb_db]
        payload = {k: v for k, v in state.items() if k != "_id"}
        payload["updated_at"] = datetime.now(timezone.utc)
        db["retrain_state"].update_one(
            {"_id": RETRAIN_STATE_DOC_ID},
            {"$set": payload},
            upsert=True,
        )
        return True
    except Exception as exc:
        logger.warning(
            "MongoDB upsert_retrain_state_sync failed: %s",
            redact_mongo_error(exc, settings.mongodb_uri),
        )
        return False
    finally:
        if client is not None:
            try:
                client.close()
            except Exception:
                pass


def sync_weather_history_sync(
    store: dict[str, Any],
    max_history_days: int = 1095,
) -> dict[str, Any]:
    """Threadpool/CLI-safe sync of daily-bucketed weather docs to MongoDB Atlas."""
    if not settings.mongodb_uri:
        return {"synced": False, "reason": "not_configured", "buckets": 0, "pruned": 0}
    client: Any | None = None
    try:
        from pymongo import UpdateOne

        buckets, cutoff_str = _build_daily_buckets(store, max_history_days=max_history_days)
        client = _create_sync_client()
        coll = client[settings.mongodb_db]["weather_history_daily"]
        coll.create_index([("district_slug", 1), ("date", 1)], unique=True)
        coll.create_index([("date", 1)])

        written = 0
        for start in range(0, len(buckets), BULK_BATCH_SIZE):
            chunk = buckets[start : start + BULK_BATCH_SIZE]
            ops = [
                UpdateOne(
                    {"district_slug": doc["district_slug"], "date": doc["date"]},
                    {"$set": doc},
                    upsert=True,
                )
                for doc in chunk
            ]
            coll.bulk_write(ops, ordered=False)
            written += len(chunk)

        delete_res = coll.delete_many({"date": {"$lt": cutoff_str}})
        pruned = int(delete_res.deleted_count or 0)
        logger.info(
            "Synced %d daily weather buckets to MongoDB Atlas (pruned %d older than %s)",
            written,
            pruned,
            cutoff_str,
        )
        return {
            "synced": True,
            "buckets": written,
            "pruned": pruned,
            "cutoff_date": cutoff_str,
        }
    except Exception as exc:
        err = redact_mongo_error(exc, settings.mongodb_uri)
        logger.warning("MongoDB sync_weather_history_sync failed: %s", err)
        return {"synced": False, "error": err, "buckets": 0, "pruned": 0}
    finally:
        if client is not None:
            try:
                client.close()
            except Exception:
                pass


mongo_db = MongoDatabase()
