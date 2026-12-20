from __future__ import annotations

import argparse
import asyncio
import logging
import math
import sys
import time
from datetime import date, datetime, timedelta, timezone

import httpx
import joblib
import pandas as pd
from sklearn.metrics import mean_absolute_error, mean_squared_error
from xgboost import XGBRegressor

from app.config import settings
from app.database import neon_db
from app.districts import DISTRICTS
from app.ml_model import FEATURE_COLUMNS, build_feature_frame

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)
logger = logging.getLogger("app.train")

# ── Constants ──

FAST_TRAINING_DISTRICTS: tuple[str, ...] = (
    "kalutara",
    "colombo",
    "kandy",
    "galle",
    "jaffna",
    "nuwara-eliya",
)
DEFAULT_DAYS_BACK = 730
FAST_DAYS_BACK = 90
DEFAULT_CHUNK_DAYS = 180
MAX_RETRIES = 3


def _fetch_chunk(
    client: httpx.Client,
    latitude: float,
    longitude: float,
    start_date: str,
    end_date: str,
) -> pd.DataFrame:
    params = {
        "latitude": latitude,
        "longitude": longitude,
        "start_date": start_date,
        "end_date": end_date,
        "hourly": ",".join(
            [
                "temperature_2m",
                "relative_humidity_2m",
                "wind_speed_10m",
                "surface_pressure",
                "precipitation",
            ]
        ),
        "timezone": settings.timezone,
    }

    last_exc: Exception | None = None
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            resp = client.get(settings.open_meteo_archive_url, params=params)
            resp.raise_for_status()
            payload = resp.json()
            hourly = payload.get("hourly", {})
            return pd.DataFrame(
                {
                    "time": hourly.get("time", []),
                    "temperature_2m": hourly.get("temperature_2m", []),
                    "relative_humidity_2m": hourly.get("relative_humidity_2m", []),
                    "wind_speed_10m": hourly.get("wind_speed_10m", []),
                    "surface_pressure": hourly.get("surface_pressure", []),
                    "precipitation": hourly.get("precipitation", []),
                }
            )
        except (httpx.HTTPError, ValueError) as exc:
            last_exc = exc
            if attempt < MAX_RETRIES:
                delay = 1.5 * attempt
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


def fetch_district_history(
    latitude: float,
    longitude: float,
    start_date: str,
    end_date: str,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
    client: httpx.Client | None = None,
) -> pd.DataFrame:
    """Fetch ERA5 hourly history in date chunks so multi-year downloads do not time out."""
    start_dt = date.fromisoformat(start_date)
    end_dt = date.fromisoformat(end_date)
    chunks: list[pd.DataFrame] = []

    def _run_with_client(http_client: httpx.Client) -> None:
        cursor = start_dt
        while cursor <= end_dt:
            chunk_end = min(cursor + timedelta(days=chunk_days - 1), end_dt)
            chunk_df = _fetch_chunk(
                client=http_client,
                latitude=latitude,
                longitude=longitude,
                start_date=cursor.isoformat(),
                end_date=chunk_end.isoformat(),
            )
            if not chunk_df.empty:
                chunks.append(chunk_df)
            cursor = chunk_end + timedelta(days=1)

    if client is not None:
        _run_with_client(client)
    else:
        with httpx.Client(timeout=45.0) as new_client:
            _run_with_client(new_client)

    if not chunks:
        return pd.DataFrame(
            columns=[
                "time",
                "temperature_2m",
                "relative_humidity_2m",
                "wind_speed_10m",
                "surface_pressure",
                "precipitation",
            ]
        )

    combined = pd.concat(chunks, ignore_index=True)
    combined = combined.drop_duplicates(subset=["time"]).sort_values("time").reset_index(drop=True)
    return combined


def train_model(
    days_back: int = DEFAULT_DAYS_BACK,
    fast: bool = False,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
) -> dict[str, object]:
    if fast:
        days_back = min(days_back, FAST_DAYS_BACK) if days_back != DEFAULT_DAYS_BACK else FAST_DAYS_BACK

    end_dt = date.today() - timedelta(days=2)
    start_dt = end_dt - timedelta(days=days_back)
    start_str = start_dt.isoformat()
    end_str = end_dt.isoformat()

    district_map = {d.slug: d for d in DISTRICTS}
    target_slugs = (
        FAST_TRAINING_DISTRICTS
        if fast
        else tuple(d.slug for d in DISTRICTS)
    )

    logger.info(
        "Fetching Open-Meteo ERA5 Archive history (%s -> %s, %d days, chunk=%dd) for %d Sri Lankan districts%s",
        start_str,
        end_str,
        days_back,
        chunk_days,
        len(target_slugs),
        " [fast bootstrap]" if fast else "",
    )

    frames: list[pd.DataFrame] = []
    used_slugs: list[str] = []

    with httpx.Client(timeout=45.0) as client:
        for slug in target_slugs:
            district = district_map.get(slug)
            if district is None:
                continue
            logger.info(
                "Downloading ERA5 archive for %s (%.4f, %.4f)",
                district.name,
                district.latitude,
                district.longitude,
            )
            raw_df = fetch_district_history(
                latitude=district.latitude,
                longitude=district.longitude,
                start_date=start_str,
                end_date=end_str,
                chunk_days=chunk_days,
                client=client,
            )
            if raw_df.empty:
                logger.warning("No archive rows returned for %s; skipping", district.name)
                continue
            feat_df = build_feature_frame(raw_df, district.latitude, district.longitude)
            feat_df["district_slug"] = slug
            frames.append(feat_df)
            used_slugs.append(slug)

    if not frames:
        raise RuntimeError("No historical data downloaded from Open-Meteo Archive API")

    dataset = pd.concat(frames, ignore_index=True)
    dataset = dataset.dropna(subset=FEATURE_COLUMNS + ["temperature_2m"]).copy()
    dataset["time_dt"] = pd.to_datetime(dataset["time"])
    dataset = dataset.sort_values("time_dt").reset_index(drop=True)

    # Time-ordered 80/20 split to prevent temporal leakage
    split_idx = int(len(dataset) * 0.8)
    train_df = dataset.iloc[:split_idx]
    val_df = dataset.iloc[split_idx:]

    X_train = train_df[FEATURE_COLUMNS]
    y_train = train_df["temperature_2m"]
    X_val = val_df[FEATURE_COLUMNS]
    y_val = val_df["temperature_2m"]

    logger.info(
        "Training XGBRegressor on %d samples (validating on %d samples)...",
        len(X_train),
        len(X_val),
    )

    model = XGBRegressor(
        n_estimators=140 if fast else 300,
        max_depth=5 if fast else 6,
        learning_rate=0.07 if fast else 0.05,
        subsample=0.85,
        colsample_bytree=0.85,
        objective="reg:squarederror",
        random_state=42,
        n_jobs=2,
    )
    model.fit(X_train, y_train, eval_set=[(X_val, y_val)], verbose=False)

    val_preds = model.predict(X_val)
    mae = float(mean_absolute_error(y_val, val_preds))
    rmse = float(math.sqrt(mean_squared_error(y_val, val_preds)))

    # Compare against Open-Meteo 24h persistence baseline on the same validation window
    baseline_preds = val_df["temp_lag_24h"]
    baseline_mae = float(mean_absolute_error(y_val, baseline_preds))
    baseline_rmse = float(math.sqrt(mean_squared_error(y_val, baseline_preds)))
    mae_improvement_pct = (
        round(((baseline_mae - mae) / baseline_mae) * 100.0, 2)
        if baseline_mae > 0
        else 0.0
    )
    rmse_improvement_pct = (
        round(((baseline_rmse - rmse) / baseline_rmse) * 100.0, 2)
        if baseline_rmse > 0
        else 0.0
    )
    trained_at = datetime.now(timezone.utc).isoformat()

    logger.info(
        "Open-Meteo 24h Baseline MAE: %.3f °C | RMSE: %.3f °C",
        baseline_mae,
        baseline_rmse,
    )
    logger.info(
        "XGBoost ML Validation    MAE: %.3f °C | RMSE: %.3f °C (MAE %+.2f%%, RMSE %+.2f%%)",
        mae,
        rmse,
        mae_improvement_pct,
        rmse_improvement_pct,
    )

    artifact_path = settings.model_path
    artifact_path.parent.mkdir(parents=True, exist_ok=True)
    bundle = {
        "model": model,
        "model_name": "XGBoost 24h Sri Lanka Temp Regressor",
        "feature_columns": FEATURE_COLUMNS,
        "trained_at": trained_at,
        "mae": round(mae, 3),
        "rmse": round(rmse, 3),
        "baseline_mae": round(baseline_mae, 3),
        "baseline_rmse": round(baseline_rmse, 3),
        "mae_improvement_pct": mae_improvement_pct,
        "rmse_improvement_pct": rmse_improvement_pct,
        "improvement_pct": mae_improvement_pct,
        "dataset_source": "Open-Meteo ERA5 Historical Archive",
        "days_back": days_back,
        "sample_count": int(len(dataset)),
        "districts_used": used_slugs,
        "date_range": {"start": start_str, "end": end_str},
    }
    joblib.dump(bundle, artifact_path)
    logger.info("Saved model artifact to %s", artifact_path)

    if settings.database_url_unpooled or settings.database_url:
        try:
            asyncio.run(
                neon_db.record_model_run(
                    model_name=bundle["model_name"],
                    mae=mae,
                    rmse=rmse,
                    sample_count=int(len(dataset)),
                    districts_used=used_slugs,
                    artifact_path=str(artifact_path),
                )
            )
            logger.info("Recorded training run metadata in Neon model_runs table")
        except Exception as exc:
            logger.warning("Could not record model run in Neon Postgres: %s", exc)
    else:
        logger.info("DATABASE_URL not set; skipping Neon model_runs insert")

    return bundle


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Train the Sri Lanka 24h XGBoost temperature model on Open-Meteo ERA5 history.",
    )
    parser.add_argument(
        "--days-back",
        type=int,
        default=DEFAULT_DAYS_BACK,
        help=f"Number of historical days to fetch (default: {DEFAULT_DAYS_BACK}).",
    )
    parser.add_argument(
        "--chunk-days",
        type=int,
        default=DEFAULT_CHUNK_DAYS,
        help=f"Max days per Open-Meteo Archive API request (default: {DEFAULT_CHUNK_DAYS}).",
    )
    parser.add_argument(
        "--fast",
        action="store_true",
        help="Fast bootstrap mode (90 days, 6 representative districts) for container startup.",
    )
    parser.add_argument(
        "--allow-fallback",
        action="store_true",
        help="Exit 0 with a warning if training fails so API startup can fall back cleanly.",
    )
    return parser.parse_args(argv)


if __name__ == "__main__":
    args = _parse_args()
    try:
        train_model(
            days_back=args.days_back,
            fast=args.fast,
            chunk_days=args.chunk_days,
        )
    except Exception as exc:
        if args.allow_fallback:
            logger.warning("Bootstrap training skipped (%s); API will start in baseline fallback", exc)
            sys.exit(0)
        raise
