from __future__ import annotations

import logging
import math
from datetime import datetime
from pathlib import Path
from typing import Any

import joblib
import numpy as np
import pandas as pd

from app.config import settings

logger = logging.getLogger(__name__)

FEATURE_COLUMNS: list[str] = [
    "latitude",
    "longitude",
    "hour_sin",
    "hour_cos",
    "doy_sin",
    "doy_cos",
    "is_sw_monsoon",
    "is_ne_monsoon",
    "is_inter_monsoon",
    "temp_lag_24h",
    "humidity_lag_24h",
    "wind_lag_24h",
    "pressure_lag_24h",
    "precip_lag_24h",
    "temp_lag_24h_mean_6h",
]


def build_feature_frame(
    df: pd.DataFrame,
    latitude: float,
    longitude: float,
) -> pd.DataFrame:
    """
    Build deterministic 24-hour lag + Sri Lankan monsoon + cyclic features.
    Expects columns: time, temperature_2m, relative_humidity_2m, wind_speed_10m,
    surface_pressure, precipitation.
    """
    frame = df.copy()
    timestamps = pd.to_datetime(frame["time"])
    hours = timestamps.dt.hour.astype(float)
    doy = timestamps.dt.dayofyear.astype(float)
    months = timestamps.dt.month

    frame["latitude"] = float(latitude)
    frame["longitude"] = float(longitude)
    frame["hour_sin"] = np.sin(2.0 * math.pi * hours / 24.0)
    frame["hour_cos"] = np.cos(2.0 * math.pi * hours / 24.0)
    frame["doy_sin"] = np.sin(2.0 * math.pi * doy / 365.25)
    frame["doy_cos"] = np.cos(2.0 * math.pi * doy / 365.25)

    # Sri Lanka monsoon seasons:
    # Southwest Monsoon (Yala): May - September
    # Northeast Monsoon (Maha): December - February
    # Inter-Monsoon: March - April, October - November
    frame["is_sw_monsoon"] = months.isin([5, 6, 7, 8, 9]).astype(float)
    frame["is_ne_monsoon"] = months.isin([12, 1, 2]).astype(float)
    frame["is_inter_monsoon"] = months.isin([3, 4, 10, 11]).astype(float)

    frame["temp_lag_24h"] = frame["temperature_2m"].shift(24)
    frame["humidity_lag_24h"] = frame["relative_humidity_2m"].shift(24)
    frame["wind_lag_24h"] = frame["wind_speed_10m"].shift(24)
    frame["pressure_lag_24h"] = frame["surface_pressure"].shift(24)
    frame["precip_lag_24h"] = frame["precipitation"].shift(24)
    frame["temp_lag_24h_mean_6h"] = (
        frame["temp_lag_24h"].rolling(window=6, min_periods=1).mean()
    )

    return frame


class WeatherMLModel:
    """Loads the trained XGBoost artifact or provides a transparent baseline fallback."""

    def __init__(self, model_path: Path | None = None) -> None:
        self.model_path = model_path or settings.model_path
        self._model: Any | None = None
        self._metadata: dict[str, Any] = {}
        self.loaded: bool = False

    def load(self) -> bool:
        if not self.model_path.exists():
            logger.info(
                "ML model artifact not found at %s; running in baseline fallback mode",
                self.model_path,
            )
            self._model = None
            self._metadata = {
                "model_name": "Open-Meteo Baseline (No ML Artifact)",
                "mode": "baseline_fallback",
                "trained_at": None,
                "mae": None,
                "rmse": None,
            }
            self.loaded = False
            return False

        try:
            bundle = joblib.load(self.model_path)
            if isinstance(bundle, dict) and "model" in bundle:
                self._model = bundle["model"]
                self._metadata = {
                    "model_name": bundle.get("model_name", "XGBoost 24h Temp Regressor"),
                    "mode": "xgboost",
                    "trained_at": bundle.get("trained_at"),
                    "mae": bundle.get("mae"),
                    "rmse": bundle.get("rmse"),
                    "sample_count": bundle.get("sample_count"),
                }
            else:
                self._model = bundle
                self._metadata = {
                    "model_name": "XGBoost 24h Temp Regressor",
                    "mode": "xgboost",
                    "trained_at": datetime.fromtimestamp(
                        self.model_path.stat().st_mtime
                    ).isoformat(),
                    "mae": None,
                    "rmse": None,
                }
            self.loaded = True
            logger.info("Loaded ML model artifact from %s", self.model_path)
            return True
        except Exception as exc:
            logger.error("Failed to load ML model artifact %s: %s", self.model_path, exc)
            self._model = None
            self._metadata = {
                "model_name": "Open-Meteo Baseline (Load Error Fallback)",
                "mode": "baseline_fallback",
                "error": str(exc),
            }
            self.loaded = False
            return False

    @property
    def metadata(self) -> dict[str, Any]:
        return {
            "loaded": self.loaded,
            "artifact_path": str(self.model_path),
            **self._metadata,
        }

    def predict_24h(
        self,
        full_hourly_df: pd.DataFrame,
        target_indices: list[int],
        latitude: float,
        longitude: float,
    ) -> list[float]:
        """
        Return 24-hour ML temperature predictions aligned with `target_indices`.
        Falls back to Open-Meteo baseline temperatures if no model is loaded.
        """
        baseline_temps = [
            round(float(full_hourly_df.iloc[idx]["temperature_2m"]), 2)
            for idx in target_indices
        ]
        if not self.loaded or self._model is None:
            return baseline_temps

        try:
            featured = build_feature_frame(full_hourly_df, latitude=latitude, longitude=longitude)
            target_rows = featured.iloc[target_indices][FEATURE_COLUMNS].copy()
            # Backfill any edge NaNs cleanly from column medians or baseline values
            for col in FEATURE_COLUMNS:
                if target_rows[col].isna().any():
                    fallback_val = (
                        float(featured[col].dropna().median())
                        if not featured[col].dropna().empty
                        else 0.0
                    )
                    target_rows[col] = target_rows[col].fillna(fallback_val)

            preds = self._model.predict(target_rows)
            return [round(float(val), 2) for val in preds]
        except Exception as exc:
            logger.warning("ML inference failed; falling back to baseline: %s", exc)
            return baseline_temps


weather_ml_model = WeatherMLModel()
