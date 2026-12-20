from __future__ import annotations

import logging
import ssl
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from sqlalchemy import DateTime, Float, Integer, String, Text, delete, desc, select, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from app.config import settings

logger = logging.getLogger(__name__)


class Base(DeclarativeBase):
    pass


class ForecastCacheRecord(Base):
    __tablename__ = "forecast_cache"

    district_slug: Mapped[str] = mapped_column(String(64), primary_key=True)
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    fetched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class AlertsCacheRecord(Base):
    __tablename__ = "alerts_cache"

    feed_key: Mapped[str] = mapped_column(String(64), primary_key=True, default="met_dept_rss")
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    fetched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class ModelRunRecord(Base):
    __tablename__ = "model_runs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    model_name: Mapped[str] = mapped_column(String(128), nullable=False)
    trained_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    mae: Mapped[float] = mapped_column(Float, nullable=False)
    rmse: Mapped[float] = mapped_column(Float, nullable=False)
    sample_count: Mapped[int] = mapped_column(Integer, nullable=False)
    districts_used: Mapped[str] = mapped_column(Text, nullable=False)
    artifact_path: Mapped[str] = mapped_column(String(256), nullable=False)


class ForecastEvaluationRecord(Base):
    __tablename__ = "forecast_evaluations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    district_slug: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    target_time: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    baseline_temp_c: Mapped[float] = mapped_column(Float, nullable=False)
    ml_temp_c: Mapped[float] = mapped_column(Float, nullable=False)
    actual_temp_c: Mapped[float | None] = mapped_column(Float, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
    )


def _normalize_asyncpg_url(raw_url: str) -> tuple[str, dict[str, Any]]:
    """Convert standard Neon postgresql:// URLs to SQLAlchemy asyncpg format + SSL connect_args."""
    url = raw_url.strip()
    if url.startswith("postgres://"):
        url = "postgresql+asyncpg://" + url[len("postgres://") :]
    elif url.startswith("postgresql://") and not url.startswith("postgresql+asyncpg://"):
        url = "postgresql+asyncpg://" + url[len("postgresql://") :]

    parsed = urlparse(url)
    query_pairs = parse_qsl(parsed.query, keep_blank_values=True)
    filtered_pairs: list[tuple[str, str]] = []
    use_ssl = "neon.tech" in (parsed.hostname or "")

    for key, val in query_pairs:
        lower_key = key.lower()
        if lower_key == "sslmode":
            if val.lower() not in {"disable", "allow"}:
                use_ssl = True
            continue
        if lower_key == "channel_binding":
            continue
        filtered_pairs.append((key, val))

    clean_url = urlunparse(parsed._replace(query=urlencode(filtered_pairs)))
    connect_args: dict[str, Any] = {}
    if use_ssl:
        ssl_ctx = ssl.create_default_context()
        connect_args["ssl"] = ssl_ctx
    return clean_url, connect_args


class NeonDatabase:
    """Async SQLAlchemy manager for Neon Serverless Postgres."""

    def __init__(self) -> None:
        self._engine: AsyncEngine | None = None
        self._session_factory: async_sessionmaker[AsyncSession] | None = None

    @property
    def is_configured(self) -> bool:
        return bool(settings.database_url)

    async def connect_and_init(self) -> None:
        if not settings.database_url:
            logger.info("DATABASE_URL not set; running without Neon Postgres persistence")
            return

        try:
            await self.init_schema()
        except Exception as exc:
            logger.warning("Neon schema initialization failed (continuing): %s", exc)

        try:
            url, connect_args = _normalize_asyncpg_url(settings.database_url)
            self._engine = create_async_engine(
                url,
                pool_pre_ping=True,
                pool_recycle=300,
                pool_size=5,
                max_overflow=5,
                connect_args=connect_args,
            )
            self._session_factory = async_sessionmaker(
                self._engine,
                expire_on_commit=False,
                class_=AsyncSession,
            )
            async with self._engine.connect() as conn:
                await conn.execute(text("SELECT 1"))
            logger.info("Connected to Neon Serverless Postgres (pooled)")
        except Exception as exc:
            logger.warning("Neon runtime connection failed; continuing without DB: %s", exc)
            self._engine = None
            self._session_factory = None

    async def init_schema(self) -> None:
        """Create tables using DATABASE_URL_UNPOOLED (falls back to DATABASE_URL)."""
        ddl_url = settings.database_url_unpooled or settings.database_url
        if not ddl_url:
            return
        url, connect_args = _normalize_asyncpg_url(ddl_url)
        ddl_engine = create_async_engine(
            url,
            pool_pre_ping=True,
            connect_args=connect_args,
        )
        try:
            async with ddl_engine.begin() as conn:
                await conn.run_sync(Base.metadata.create_all)
            logger.info("Verified Neon Postgres schema tables")
        finally:
            await ddl_engine.dispose()

    async def close(self) -> None:
        if self._engine is not None:
            await self._engine.dispose()
            self._engine = None
            self._session_factory = None

    async def ping(self) -> dict[str, Any]:
        if not self.is_configured:
            return {"connected": False, "configured": False, "error": "DATABASE_URL not configured"}
        if self._engine is None:
            return {"connected": False, "configured": True, "error": "engine_not_initialized"}
        try:
            async with self._engine.connect() as conn:
                await conn.execute(text("SELECT 1"))
            return {"connected": True, "configured": True, "error": None}
        except Exception as exc:
            return {"connected": False, "configured": True, "error": str(exc)}

    async def get_forecast_cache(self, district_slug: str) -> dict[str, Any] | None:
        if self._session_factory is None:
            return None
        try:
            now = datetime.now(timezone.utc)
            async with self._session_factory() as session:
                stmt = select(ForecastCacheRecord).where(
                    ForecastCacheRecord.district_slug == district_slug,
                    ForecastCacheRecord.expires_at > now,
                )
                row = (await session.execute(stmt)).scalar_one_or_none()
                return dict(row.payload) if row is not None else None
        except Exception as exc:
            logger.warning("Neon get_forecast_cache failed for %s: %s", district_slug, exc)
            return None

    async def upsert_forecast_cache(
        self,
        district_slug: str,
        payload: dict[str, Any],
        expires_at: datetime,
    ) -> None:
        if self._session_factory is None:
            return
        try:
            now = datetime.now(timezone.utc)
            async with self._session_factory() as session:
                existing = await session.get(ForecastCacheRecord, district_slug)
                if existing is None:
                    session.add(
                        ForecastCacheRecord(
                            district_slug=district_slug,
                            payload=payload,
                            fetched_at=now,
                            expires_at=expires_at,
                        )
                    )
                else:
                    existing.payload = payload
                    existing.fetched_at = now
                    existing.expires_at = expires_at
                await session.commit()
        except Exception as exc:
            logger.warning("Neon upsert_forecast_cache failed for %s: %s", district_slug, exc)

    async def get_alerts_cache(self, feed_key: str = "met_dept_rss") -> dict[str, Any] | None:
        if self._session_factory is None:
            return None
        try:
            now = datetime.now(timezone.utc)
            async with self._session_factory() as session:
                stmt = select(AlertsCacheRecord).where(
                    AlertsCacheRecord.feed_key == feed_key,
                    AlertsCacheRecord.expires_at > now,
                )
                row = (await session.execute(stmt)).scalar_one_or_none()
                return dict(row.payload) if row is not None else None
        except Exception as exc:
            logger.warning("Neon get_alerts_cache failed: %s", exc)
            return None

    async def upsert_alerts_cache(
        self,
        payload: dict[str, Any],
        expires_at: datetime,
        feed_key: str = "met_dept_rss",
    ) -> None:
        if self._session_factory is None:
            return
        try:
            now = datetime.now(timezone.utc)
            async with self._session_factory() as session:
                existing = await session.get(AlertsCacheRecord, feed_key)
                if existing is None:
                    session.add(
                        AlertsCacheRecord(
                            feed_key=feed_key,
                            payload=payload,
                            fetched_at=now,
                            expires_at=expires_at,
                        )
                    )
                else:
                    existing.payload = payload
                    existing.fetched_at = now
                    existing.expires_at = expires_at
                await session.commit()
        except Exception as exc:
            logger.warning("Neon upsert_alerts_cache failed: %s", exc)

    async def record_model_run(
        self,
        model_name: str,
        mae: float,
        rmse: float,
        sample_count: int,
        districts_used: list[str],
        artifact_path: str,
    ) -> None:
        ddl_url = settings.database_url_unpooled or settings.database_url
        if not ddl_url:
            return
        url, connect_args = _normalize_asyncpg_url(ddl_url)
        engine = create_async_engine(url, pool_pre_ping=True, connect_args=connect_args)
        session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)
        try:
            async with engine.begin() as conn:
                await conn.run_sync(Base.metadata.create_all)
            async with session_factory() as session:
                session.add(
                    ModelRunRecord(
                        model_name=model_name,
                        trained_at=datetime.now(timezone.utc),
                        mae=mae,
                        rmse=rmse,
                        sample_count=sample_count,
                        districts_used=",".join(districts_used),
                        artifact_path=artifact_path,
                    )
                )
                await session.commit()
        finally:
            await engine.dispose()

    async def get_latest_model_run(self) -> dict[str, Any] | None:
        if self._session_factory is None:
            return None
        try:
            async with self._session_factory() as session:
                stmt = select(ModelRunRecord).order_by(desc(ModelRunRecord.trained_at)).limit(1)
                row = (await session.execute(stmt)).scalar_one_or_none()
                if row is None:
                    return None
                return {
                    "model_name": row.model_name,
                    "trained_at": row.trained_at.isoformat(),
                    "mae": round(row.mae, 3),
                    "rmse": round(row.rmse, 3),
                    "sample_count": row.sample_count,
                    "districts_used": row.districts_used.split(",") if row.districts_used else [],
                }
        except Exception as exc:
            logger.warning("Neon get_latest_model_run failed: %s", exc)
            return None

    async def cleanup_expired_cache(self) -> int:
        if self._session_factory is None:
            return 0
        try:
            now = datetime.now(timezone.utc)
            async with self._session_factory() as session:
                res1 = await session.execute(
                    delete(ForecastCacheRecord).where(ForecastCacheRecord.expires_at < now)
                )
                res2 = await session.execute(
                    delete(AlertsCacheRecord).where(AlertsCacheRecord.expires_at < now)
                )
                await session.commit()
                return (res1.rowcount or 0) + (res2.rowcount or 0)
        except Exception as exc:
            logger.warning("Neon cleanup_expired_cache failed: %s", exc)
            return 0


neon_db = NeonDatabase()
