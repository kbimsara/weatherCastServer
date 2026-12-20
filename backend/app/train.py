from __future__ import annotations

import asyncio
import logging
import math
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

TRAINING_DISTRICTS = ("kalutara", "colombo", "kandy", "galle", "jaffna", "nuwara-eliya")


def fetch_district_history(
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
    with httpx.Client(timeout=30.0) as client:
        resp = client.get(settings.open_meteo_archive_url, params=params)
        resp.raise_for_status()
        payload = resp.json()

    hourly = payload.get("hourly", {})
    df = pd.DataFrame(
        {
            "time": hourly.get("time", []),
            "temperature_2m": hourly.get("temperature_2m", []),
            "relative_humidity_2m": hourly.get("relative_humidity_2m", []),
            "wind_speed_10m": hourly.get("wind_speed_10m", []),
            "surface_pressure": hourly.get("surface_pressure", []),
            "precipitation": hourly.get("precipitation", []),
        }
    )
    return df


def train_model(days_back: int = 180) -> None:
    end_dt = date.today() - timedelta(days=2)
    start_dt = end_dt - timedelta(days=days_back)
    start_str = start_dt.isoformat()
    end_str = end_dt.isoformat()

    logger.info(
        "Fetching Open-Meteo Archive history (%s -> %s) for %d representative districts",
        start_str,
        end_str,
        len(TRAINING_DISTRICTS),
    )

    district_map = {d.slug: d for d in DISTRICTS}
    frames: list[pd.DataFrame] = []
    used_slugs: list[str] = []

    for slug in TRAINING_DISTRICTS:
        district = district_map.get(slug)
        if district is None:
            continue
        logger.info("Downloading archive for %s (%.4f, %.4f)", district.name, district.latitude, district.longitude)
        raw_df = fetch_district_history(
            latitude=district.latitude,
            longitude=district.longitude,
            start_date=start_str,
            end_date=end_str,
        )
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
        n_estimators=260,
        max_depth=6,
        learning_rate=0.05,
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
    trained_at = datetime.now(timezone.utc).isoformat()

    logger.info("Validation MAE: %.3f °C | RMSE: %.3f °C", mae, rmse)

    artifact_path = settings.model_path
    artifact_path.parent.mkdir(parents=True, exist_ok=True)
    bundle = {
        "model": model,
        "model_name": "XGBoost 24h Sri Lanka Temp Regressor",
        "feature_columns": FEATURE_COLUMNS,
        "trained_at": trained_at,
        "mae": round(mae, 3),
        "rmse": round(rmse, 3),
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


if __name__ == "__main__":
    train_model()
