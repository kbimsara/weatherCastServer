from __future__ import annotations

import json
import logging
import math
import os
import tempfile
import threading
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Sequence

import httpx
import pandas as pd

from app.config import settings
from app.districts import DISTRICTS, DISTRICTS_BY_SLUG

logger = logging.getLogger(__name__)

# ── Constants ──

SCHEMA_VERSION = 1
HOURLY_FIELDS: tuple[str, ...] = (
    "temperature_2m",
    "relative_humidity_2m",
    "wind_speed_10m",
    "surface_pressure",
    "precipitation",
)
DATAFRAME_COLUMNS: list[str] = ["time", *HOURLY_FIELDS]
DEFAULT_DAYS_BACK = 730
FAST_DAYS_BACK = 90
DEFAULT_CHUNK_DAYS = 180
MAX_RETRIES = 4
RETRY_BASE_DELAY_SECONDS = 2.0

_summary_cache_lock = threading.Lock()
_summary_cache: dict[str, tuple[int, int, dict[str, Any]]] = {}


# ── Atomic File Utilities ──

def atomic_write_json(
    path: Path,
    payload: Any,
    *,
    indent: int | None = None,
) -> None:
    """Write JSON atomically via temp file in the target directory + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(path.parent),
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = tmp_file.name
            if indent is None:
                json.dump(payload, tmp_file, separators=(",", ":"), ensure_ascii=False)
            else:
                json.dump(payload, tmp_file, indent=indent, ensure_ascii=False)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        try:
            os.chmod(tmp_path, 0o644)
        except OSError:
            pass
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise


# ── Record Normalization & Gap Detection ──

def _to_finite_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    return num


def _is_valid_iso_timestamp(raw_time: Any) -> bool:
    if not isinstance(raw_time, str) or len(raw_time) < 10:
        return False
    normalized = raw_time[:-1] + "+00:00" if raw_time.endswith("Z") else raw_time
    try:
        datetime.fromisoformat(normalized)
    except ValueError:
        return False
    return True


def _clean_and_dedupe_records(
    records: Sequence[dict[str, Any]],
    *,
    cutoff_start: date | None = None,
    cutoff_end: date | None = None,
) -> list[dict[str, Any]]:
    start_str = cutoff_start.isoformat() if cutoff_start is not None else None
    end_str = cutoff_end.isoformat() if cutoff_end is not None else None
    by_time: dict[str, dict[str, Any]] = {}

    for row in records:
        if not isinstance(row, dict):
            continue
        raw_time = row.get("time")
        if not _is_valid_iso_timestamp(raw_time):
            continue
        day_str = raw_time[:10]
        if start_str is not None and day_str < start_str:
            continue
        if end_str is not None and day_str > end_str:
            continue

        temp = _to_finite_float(row.get("temperature_2m"))
        if temp is None:
            continue

        by_time[raw_time] = {
            "time": raw_time,
            "temperature_2m": temp,
            "relative_humidity_2m": _to_finite_float(row.get("relative_humidity_2m")),
            "wind_speed_10m": _to_finite_float(row.get("wind_speed_10m")),
            "surface_pressure": _to_finite_float(row.get("surface_pressure")),
            "precipitation": _to_finite_float(row.get("precipitation")),
        }

    return [by_time[ts] for ts in sorted(by_time)]


def _compute_missing_ranges(
    existing_records: Sequence[dict[str, Any]],
    requested_start: date,
    requested_end: date,
) -> list[tuple[date, date]]:
    if requested_start > requested_end:
        return []
    if not existing_records:
        return [(requested_start, requested_end)]

    existing_dates = {rec["time"][:10] for rec in existing_records if isinstance(rec.get("time"), str)}
    missing_ranges: list[tuple[date, date]] = []
    range_start: date | None = None
    cursor = requested_start

    while cursor <= requested_end:
        if cursor.isoformat() not in existing_dates:
            if range_start is None:
                range_start = cursor
        elif range_start is not None:
            missing_ranges.append((range_start, cursor - timedelta(days=1)))
            range_start = None
        cursor += timedelta(days=1)

    if range_start is not None:
        missing_ranges.append((range_start, requested_end))

    return missing_ranges


# ── Open-Meteo ERA5 Fetcher ──

def _retry_delay_seconds(exc: Exception, attempt: int) -> float:
    if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 429:
        retry_after = exc.response.headers.get("Retry-After")
        if retry_after:
            try:
                return min(30.0, max(1.0, float(retry_after)))
            except ValueError:
                pass
    return min(30.0, RETRY_BASE_DELAY_SECONDS * (2 ** (attempt - 1)))


def _fetch_chunk_records(
    client: httpx.Client,
    latitude: float,
    longitude: float,
    start_date: str,
    end_date: str,
) -> list[dict[str, Any]]:
    params = {
        "latitude": latitude,
        "longitude": longitude,
        "start_date": start_date,
        "end_date": end_date,
        "hourly": ",".join(HOURLY_FIELDS),
        "timezone": settings.timezone,
    }

    last_exc: Exception | None = None
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            resp = client.get(settings.open_meteo_archive_url, params=params)
            resp.raise_for_status()
            payload = resp.json()
            hourly = payload.get("hourly", {})
            times = hourly.get("time", [])
            if not isinstance(times, list):
                return []

            columns = {field: hourly.get(field, []) for field in HOURLY_FIELDS}
            raw_rows: list[dict[str, Any]] = []
            for idx, ts in enumerate(times):
                raw_rows.append(
                    {
                        "time": ts,
                        **{
                            field: columns[field][idx] if idx < len(columns[field]) else None
                            for field in HOURLY_FIELDS
                        },
                    }
                )
            return _clean_and_dedupe_records(raw_rows)
        except (httpx.HTTPError, ValueError) as exc:
            last_exc = exc
            if attempt < MAX_RETRIES:
                delay = _retry_delay_seconds(exc, attempt)
                logger.warning(
                    "Archive request failed (%s -> %s, attempt %d/%d): %s; retrying in %.1fs",
                    start_date,
                    end_date,
                    attempt,
                    MAX_RETRIES,
                    exc,
                    delay,
                )
                time.sleep(delay)

    assert last_exc is not None
    raise last_exc


def fetch_district_history_records(
    latitude: float,
    longitude: float,
    start_date: str,
    end_date: str,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
    client: httpx.Client | None = None,
) -> list[dict[str, Any]]:
    """Fetch ERA5 hourly history in date chunks and return cleaned, sorted records."""
    start_dt = date.fromisoformat(start_date)
    end_dt = date.fromisoformat(end_date)
    if start_dt > end_dt:
        return []

    collected: list[dict[str, Any]] = []

    def _run_with_client(http_client: httpx.Client) -> None:
        cursor = start_dt
        while cursor <= end_dt:
            chunk_end = min(cursor + timedelta(days=max(1, chunk_days) - 1), end_dt)
            chunk_rows = _fetch_chunk_records(
                client=http_client,
                latitude=latitude,
                longitude=longitude,
                start_date=cursor.isoformat(),
                end_date=chunk_end.isoformat(),
            )
            if chunk_rows:
                collected.extend(chunk_rows)
            cursor = chunk_end + timedelta(days=1)

    if client is not None:
        _run_with_client(client)
    else:
        with httpx.Client(timeout=45.0) as new_client:
            _run_with_client(new_client)

    return _clean_and_dedupe_records(collected, cutoff_start=start_dt, cutoff_end=end_dt)


# ── Persistent JSON Store Operations ──

def _empty_store() -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "updated_at": None,
        "timezone": settings.timezone,
        "total_records": 0,
        "date_range": {"start": None, "end": None},
        "districts": {},
    }


def _recompute_store_metadata(store: dict[str, Any]) -> dict[str, Any]:
    districts = store.get("districts")
    if not isinstance(districts, dict):
        districts = {}
        store["districts"] = districts

    total_records = 0
    min_date: str | None = None
    max_date: str | None = None

    for entry in districts.values():
        if not isinstance(entry, dict):
            continue
        records = entry.get("records")
        if not isinstance(records, list) or not records:
            continue
        total_records += len(records)
        first_day = str(records[0]["time"])[:10]
        last_day = str(records[-1]["time"])[:10]
        if min_date is None or first_day < min_date:
            min_date = first_day
        if max_date is None or last_day > max_date:
            max_date = last_day

    store["schema_version"] = SCHEMA_VERSION
    store["updated_at"] = datetime.now(timezone.utc).isoformat()
    store["timezone"] = settings.timezone
    store["total_records"] = total_records
    store["date_range"] = {"start": min_date, "end": max_date}
    return store


def _backup_corrupt_store(target_path: Path) -> Path | None:
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup_path = target_path.with_name(f"{target_path.name}.corrupt.{timestamp}")
    try:
        os.replace(target_path, backup_path)
        try:
            os.chmod(backup_path, 0o644)
        except OSError:
            pass
        logger.warning("Backed up corrupt weather store %s -> %s", target_path, backup_path)
        return backup_path
    except OSError as exc:
        logger.warning("Could not back up corrupt weather store %s: %s", target_path, exc)
        return None


def load_weather_store(json_path: Path | str | None = None) -> dict[str, Any]:
    """Load the persistent weather JSON store, returning an empty scaffold if absent."""
    target_path = Path(json_path) if json_path is not None else settings.weather_data_path
    if not target_path.exists():
        return _empty_store()

    try:
        with target_path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict) or not isinstance(data.get("districts"), dict):
            logger.warning("Invalid weather store schema at %s; backing up and starting fresh", target_path)
            _backup_corrupt_store(target_path)
            return _empty_store()
        return data
    except (json.JSONDecodeError, ValueError) as exc:
        logger.warning("Corrupt JSON in weather store at %s (%s); backing up and starting fresh", target_path, exc)
        _backup_corrupt_store(target_path)
        return _empty_store()
    except OSError as exc:
        logger.warning("Failed to read weather store at %s (%s); starting fresh", target_path, exc)
        return _empty_store()


def update_weather_store(
    json_path: Path | str | None = None,
    target_slugs: Sequence[str] | None = None,
    days_back: int = DEFAULT_DAYS_BACK,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
    max_history_days: int | None = None,
    end_dt: date | None = None,
    client: httpx.Client | None = None,
) -> dict[str, Any]:
    """Incrementally backfill missing ERA5 history into the persistent JSON store."""
    target_path = Path(json_path) if json_path is not None else settings.weather_data_path
    resolved_end_dt = end_dt if end_dt is not None else (date.today() - timedelta(days=2))
    resolved_days_back = max(1, days_back)
    requested_start = resolved_end_dt - timedelta(days=resolved_days_back - 1)
    retention_days = settings.max_history_days if max_history_days is None else max_history_days
    retention_start = (
        resolved_end_dt - timedelta(days=retention_days - 1)
        if retention_days and retention_days > 0
        else None
    )
    if retention_start is not None and requested_start < retention_start:
        requested_start = retention_start

    slugs = tuple(target_slugs) if target_slugs is not None else tuple(d.slug for d in DISTRICTS)
    store = load_weather_store(target_path)
    districts_store: dict[str, Any] = store.setdefault("districts", {})

    def _run_updates(http_client: httpx.Client) -> tuple[int, int]:
        fetched_records = 0
        updated_districts = 0

        for slug in slugs:
            district = DISTRICTS_BY_SLUG.get(slug)
            if district is None:
                logger.warning("Skipping unknown district slug: %s", slug)
                continue

            existing_entry = districts_store.get(slug)
            raw_existing = (
                existing_entry.get("records", [])
                if isinstance(existing_entry, dict) and isinstance(existing_entry.get("records"), list)
                else []
            )
            existing_records = _clean_and_dedupe_records(
                raw_existing,
                cutoff_start=retention_start,
                cutoff_end=resolved_end_dt,
            )

            missing_ranges = _compute_missing_ranges(
                existing_records,
                requested_start=requested_start,
                requested_end=resolved_end_dt,
            )

            new_records: list[dict[str, Any]] = []
            if missing_ranges:
                logger.info(
                    "Updating %s with %d missing date range(s) within %s -> %s",
                    district.name,
                    len(missing_ranges),
                    requested_start.isoformat(),
                    resolved_end_dt.isoformat(),
                )
                for range_start, range_end in missing_ranges:
                    rows = fetch_district_history_records(
                        latitude=district.latitude,
                        longitude=district.longitude,
                        start_date=range_start.isoformat(),
                        end_date=range_end.isoformat(),
                        chunk_days=chunk_days,
                        client=http_client,
                    )
                    if rows:
                        new_records.extend(rows)
                        fetched_records += len(rows)
                updated_districts += 1

            merged_records = _clean_and_dedupe_records(
                [*existing_records, *new_records],
                cutoff_start=retention_start,
                cutoff_end=resolved_end_dt,
            )
            districts_store[slug] = {
                "name": district.name,
                "latitude": district.latitude,
                "longitude": district.longitude,
                "records": merged_records,
            }

        return updated_districts, fetched_records

    if client is not None:
        updated_districts, fetched_records = _run_updates(client)
    else:
        with httpx.Client(timeout=45.0) as new_client:
            updated_districts, fetched_records = _run_updates(new_client)

    # Enforce rolling retention on any non-target districts already stored
    target_set = set(slugs)
    for slug, entry in list(districts_store.items()):
        if slug in target_set or not isinstance(entry, dict):
            continue
        raw_existing = entry.get("records")
        if isinstance(raw_existing, list):
            entry["records"] = _clean_and_dedupe_records(
                raw_existing,
                cutoff_start=retention_start,
                cutoff_end=resolved_end_dt,
            )

    _recompute_store_metadata(store)
    atomic_write_json(target_path, store)
    logger.info(
        "Saved weather store to %s (%d total records, %d districts updated, %d new rows fetched, range=%s..%s)",
        target_path,
        store["total_records"],
        updated_districts,
        fetched_records,
        store["date_range"]["start"],
        store["date_range"]["end"],
    )
    return store


def load_district_dataframes(
    json_path: Path | str | None = None,
    target_slugs: Sequence[str] | None = None,
) -> tuple[dict[str, tuple[dict[str, Any], pd.DataFrame]], dict[str, Any]]:
    """Load district records from the persistent JSON store as sorted DataFrames."""
    target_path = Path(json_path) if json_path is not None else settings.weather_data_path
    if not target_path.exists():
        raise FileNotFoundError(f"Weather history JSON store not found at {target_path}")

    with target_path.open("r", encoding="utf-8") as fh:
        store = json.load(fh)

    if not isinstance(store, dict) or not isinstance(store.get("districts"), dict):
        raise ValueError(f"Invalid weather history JSON schema at {target_path}")

    districts_raw: dict[str, Any] = store["districts"]
    selected_slugs = (
        tuple(target_slugs)
        if target_slugs is not None
        else tuple(districts_raw.keys())
    )

    result: dict[str, tuple[dict[str, Any], pd.DataFrame]] = {}
    for slug in selected_slugs:
        entry = districts_raw.get(slug)
        if not isinstance(entry, dict):
            continue
        cleaned = _clean_and_dedupe_records(entry.get("records", []))
        if not cleaned:
            continue
        df = pd.DataFrame(cleaned, columns=DATAFRAME_COLUMNS)
        info = {
            "slug": slug,
            "name": entry.get("name", slug),
            "latitude": float(entry["latitude"]),
            "longitude": float(entry["longitude"]),
        }
        result[slug] = (info, df)

    meta = {
        "schema_version": store.get("schema_version"),
        "updated_at": store.get("updated_at"),
        "timezone": store.get("timezone"),
        "total_records": int(store.get("total_records", 0)),
        "date_range": store.get("date_range") or {"start": None, "end": None},
        "districts_count": len(districts_raw),
        "path": str(target_path),
    }
    return result, meta


def get_weather_store_summary(json_path: Path | str | None = None) -> dict[str, Any]:
    """Return lightweight metadata about the JSON store, cached by file mtime and size."""
    target_path = Path(json_path) if json_path is not None else settings.weather_data_path
    cache_key = str(target_path)

    if not target_path.exists():
        return {
            "path": cache_key,
            "exists": False,
            "schema_version": None,
            "total_records": 0,
            "districts_count": 0,
            "date_range": {"start": None, "end": None},
            "updated_at": None,
            "file_size_bytes": None,
        }

    try:
        stat = target_path.stat()
    except OSError:
        return {
            "path": cache_key,
            "exists": False,
            "schema_version": None,
            "total_records": 0,
            "districts_count": 0,
            "date_range": {"start": None, "end": None},
            "updated_at": None,
            "file_size_bytes": None,
        }

    with _summary_cache_lock:
        cached = _summary_cache.get(cache_key)
        if cached is not None and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
            return dict(cached[2])

    try:
        with target_path.open("r", encoding="utf-8") as fh:
            store = json.load(fh)
        districts = store.get("districts") if isinstance(store, dict) else {}
        summary = {
            "path": cache_key,
            "exists": True,
            "schema_version": store.get("schema_version") if isinstance(store, dict) else None,
            "total_records": int(store.get("total_records", 0)) if isinstance(store, dict) else 0,
            "districts_count": len(districts) if isinstance(districts, dict) else 0,
            "date_range": (
                store.get("date_range") if isinstance(store, dict) and isinstance(store.get("date_range"), dict)
                else {"start": None, "end": None}
            ),
            "updated_at": store.get("updated_at") if isinstance(store, dict) else None,
            "file_size_bytes": int(stat.st_size),
        }
    except (OSError, ValueError) as exc:
        logger.warning("Failed to summarize weather store at %s: %s", target_path, exc)
        summary = {
            "path": cache_key,
            "exists": True,
            "schema_version": None,
            "total_records": 0,
            "districts_count": 0,
            "date_range": {"start": None, "end": None},
            "updated_at": None,
            "file_size_bytes": int(stat.st_size),
            "error": str(exc),
        }

    with _summary_cache_lock:
        _summary_cache[cache_key] = (stat.st_mtime_ns, stat.st_size, summary)
    return dict(summary)
