from __future__ import annotations

import json
import logging
import time
from typing import Any
from urllib.parse import quote, urlparse, urlunparse

from redis.asyncio import Redis

logger = logging.getLogger(__name__)


def _build_redis_url(redis_url: str, password: str | None) -> str:
    if not password:
        return redis_url
    parsed = urlparse(redis_url)
    if parsed.password:
        return redis_url
    host = parsed.hostname or "localhost"
    port = parsed.port or 6379
    user = parsed.username or ""
    encoded_password = quote(password, safe="")
    auth = f"{user}:{encoded_password}@" if user else f":{encoded_password}@"
    netloc = f"{auth}{host}:{port}"
    return urlunparse(parsed._replace(netloc=netloc))


class RedisCache:
    """Shared async Redis client with safe fallback when Redis is unavailable."""

    def __init__(self) -> None:
        self._client: Redis | None = None

    async def connect(self, redis_url: str, password: str | None = None) -> None:
        url = _build_redis_url(redis_url, password)
        try:
            self._client = Redis.from_url(
                url,
                encoding="utf-8",
                decode_responses=True,
                socket_connect_timeout=2.0,
                socket_timeout=2.0,
                health_check_interval=30,
            )
            await self._client.ping()
            logger.info("Connected to Redis cache")
        except Exception as exc:
            logger.warning("Redis unavailable at startup; continuing with fallback: %s", exc)
            await self.close()

    async def close(self) -> None:
        if self._client is not None:
            try:
                await self._client.aclose()
            except Exception as exc:
                logger.warning("Error closing Redis client: %s", exc)
            finally:
                self._client = None

    async def ping(self) -> dict[str, Any]:
        if self._client is None:
            return {"connected": False, "latency_ms": None, "error": "client_not_initialized"}
        start = time.perf_counter()
        try:
            pong = await self._client.ping()
            latency_ms = round((time.perf_counter() - start) * 1000.0, 2)
            return {"connected": bool(pong), "latency_ms": latency_ms, "error": None}
        except Exception as exc:
            return {"connected": False, "latency_ms": None, "error": str(exc)}

    async def get_json(self, key: str) -> Any | None:
        if self._client is None:
            return None
        try:
            raw = await self._client.get(key)
            if raw is None:
                return None
            return json.loads(raw)
        except Exception as exc:
            logger.warning("Redis get_json failed for %s: %s", key, exc)
            return None

    async def set_json(self, key: str, value: Any, ttl_seconds: int = 1200) -> bool:
        if self._client is None:
            return False
        try:
            payload = json.dumps(value, separators=(",", ":"), ensure_ascii=False)
            await self._client.set(key, payload, ex=ttl_seconds)
            return True
        except Exception as exc:
            logger.warning("Redis set_json failed for %s: %s", key, exc)
            return False

    async def acquire_lock(self, key: str, ttl_seconds: int = 15) -> bool:
        """Best-effort distributed lock to coalesce concurrent cache misses."""
        if self._client is None:
            return True
        try:
            acquired = await self._client.set(key, "1", nx=True, ex=ttl_seconds)
            return bool(acquired)
        except Exception as exc:
            logger.warning("Redis acquire_lock failed for %s: %s", key, exc)
            return True

    async def release_lock(self, key: str) -> None:
        if self._client is None:
            return
        try:
            await self._client.delete(key)
        except Exception as exc:
            logger.warning("Redis release_lock failed for %s: %s", key, exc)

    async def delete_by_prefix(self, prefix: str) -> int:
        """Delete all keys matching `prefix*` using SCAN to avoid blocking Redis."""
        if self._client is None:
            return 0
        deleted = 0
        batch: list[str] = []
        try:
            async for key in self._client.scan_iter(match=f"{prefix}*", count=100):
                batch.append(key)
                if len(batch) >= 100:
                    deleted += int(await self._client.delete(*batch))
                    batch.clear()
            if batch:
                deleted += int(await self._client.delete(*batch))
            return deleted
        except Exception as exc:
            logger.warning("Redis delete_by_prefix failed for %s: %s", prefix, exc)
            return deleted


redis_cache = RedisCache()
