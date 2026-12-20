from __future__ import annotations

import logging
import math
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

import joblib
import numpy as np
import pandas as pd

from app.config import settings

logger = logging.getLogger(__name__)

# ── Feature Definitions ──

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


# ── Model Wrapper & Hot-Reloading ──

class WeatherMLModel:
    """Loads the trained XGBoost artifact with hot-reloading and baseline fallback."""

    def __init__(self, model_path: Path | None = None) -> None:
        self.model_path = model_path or settings.model_path
        self._model: Any | None = None
        self._metadata: dict[str, Any] = self._fallback_metadata(
            "Open-Meteo Baseline (No ML Artifact)"
        )
        self._loaded_mtime_ns: int | None = None
        self._lock = threading.Lock()
        self.loaded: bool = False

    @staticmethod
    def _fallback_metadata(model_name: str, error: str | None = None) -> dict[str, Any]:
        meta: dict[str, Any] = {
            "model_name": model_name,
            "mode": "baseline_fallback",
            "trained_at": None,
            "mae": None,
            "rmse": None,
            "baseline_mae": None,
            "baseline_rmse": None,
            "mae_improvement_pct": None,
            "rmse_improvement_pct": None,
            "improvement_pct": None,
            "sample_count": None,
            "dataset_source": None,
            "days_back": None,
            "districts_used": None,
            "date_range": None,
            "comparison": None,
        }
        if error is not None:
            meta["error"] = error
        return meta

    def _load_locked(self) -> bool:
        if not self.model_path.exists():
            logger.info(
                "ML model artifact not found at %s; running in baseline fallback mode",
                self.model_path,
            )
            self._model = None
            self._metadata = self._fallback_metadata("Open-Meteo Baseline (No ML Artifact)")
            self._loaded_mtime_ns = None
            self.loaded = False
            return False

        try:
            stat = self.model_path.stat()
            bundle = joblib.load(self.model_path)
            if isinstance(bundle, dict) and "model" in bundle:
                self._model = bundle["model"]
                mae = bundle.get("mae")
                rmse = bundle.get("rmse")
                baseline_mae = bundle.get("baseline_mae")
                baseline_rmse = bundle.get("baseline_rmse")
                mae_imp = bundle.get("mae_improvement_pct")
                rmse_imp = bundle.get("rmse_improvement_pct")
                comparison = None
                if baseline_mae is not None and mae is not None:
                    comparison = {
                        "baseline_name": "Open-Meteo 24h Persistence",
                        "baseline_mae": baseline_mae,
                        "baseline_rmse": baseline_rmse,
                        "ml_mae": mae,
                        "ml_rmse": rmse,
                        "mae_improvement_pct": mae_imp,
                        "rmse_improvement_pct": rmse_imp,
                    }

                self._metadata = {
                    "model_name": bundle.get("model_name", "XGBoost 24h Temp Regressor"),
                    "mode": "xgboost",
                    "trained_at": bundle.get("trained_at"),
                    "mae": mae,
                    "rmse": rmse,
                    "baseline_mae": baseline_mae,
                    "baseline_rmse": baseline_rmse,
                    "mae_improvement_pct": mae_imp,
                    "rmse_improvement_pct": rmse_imp,
                    "improvement_pct": bundle.get("improvement_pct", mae_imp),
                    "sample_count": bundle.get("sample_count"),
                    "dataset_source": bundle.get("dataset_source"),
                    "days_back": bundle.get("days_back"),
                    "districts_used": bundle.get("districts_used"),
                    "date_range": bundle.get("date_range"),
                    "comparison": comparison,
                }
            else:
                self._model = bundle
                self._metadata = {
                    "model_name": "XGBoost 24h Temp Regressor",
                    "mode": "xgboost",
                    "trained_at": datetime.fromtimestamp(stat.st_mtime).isoformat(),
                    "mae": None,
                    "rmse": None,
                    "baseline_mae": None,
                    "baseline_rmse": None,
                    "mae_improvement_pct": None,
                    "rmse_improvement_pct": None,
                    "improvement_pct": None,
                    "sample_count": None,
                    "dataset_source": None,
                    "days_back": None,
                    "districts_used": None,
                    "date_range": None,
                    "comparison": None,
                }

            self._loaded_mtime_ns = stat.st_mtime_ns
            self.loaded = True
            logger.info("Loaded ML model artifact from %s", self.model_path)
            return True
        except Exception as exc:
            logger.error("Failed to load ML model artifact %s: %s", self.model_path, exc)
            self._model = None
            self._metadata = self._fallback_metadata(
                "Open-Meteo Baseline (Load Error Fallback)",
                error=str(exc),
            )
            self._loaded_mtime_ns = None
            self.loaded = False
            return False

    def load(self) -> bool:
        with self._lock:
            return self._load_locked()

    def _maybe_reload(self) -> None:
        exists = self.model_path.exists()
        if not exists:
            if self.loaded:
                with self._lock:
                    if not self.model_path.exists() and self.loaded:
                        self._load_locked()
            return

        try:
            current_mtime_ns = self.model_path.stat().st_mtime_ns
        except OSError:
            return

        if not self.loaded or current_mtime_ns != self._loaded_mtime_ns:
            with self._lock:
                try:
                    latest_mtime_ns = self.model_path.stat().st_mtime_ns
                except OSError:
                    return
                if not self.loaded or latest_mtime_ns != self._loaded_mtime_ns:
                    logger.info("Detected updated ML artifact at %s; hot-reloading", self.model_path)
                    self._load_locked()

    @property
    def metadata(self) -> dict[str, Any]:
        self._maybe_reload()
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
        self._maybe_reload()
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
