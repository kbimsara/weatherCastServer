from __future__ import annotations

import argparse
import asyncio
import json
import logging
import math
import os
import shutil
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
import joblib
import pandas as pd
from sklearn.metrics import mean_absolute_error, mean_squared_error
from xgboost import XGBRegressor

from app.config import settings
from app.database import neon_db
from app.districts import DISTRICTS
from app.ml_model import FEATURE_COLUMNS, build_feature_frame
from app.mongo_db import record_model_run_sync
from app.weather_data_store import (
    DATAFRAME_COLUMNS,
    DEFAULT_CHUNK_DAYS,
    DEFAULT_DAYS_BACK,
    FAST_DAYS_BACK,
    atomic_write_json,
    fetch_district_history_records,
    load_district_dataframes,
    update_weather_store,
)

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
PROMOTION_MAE_TOLERANCE = 1.02
MAX_TRAINING_HISTORY_ENTRIES = 200


# ── Helpers ──

def fetch_district_history(
    latitude: float,
    longitude: float,
    start_date: str,
    end_date: str,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
    client: httpx.Client | None = None,
) -> pd.DataFrame:
    """Fetch ERA5 hourly history in date chunks as a cleaned, sorted DataFrame."""
    rows = fetch_district_history_records(
        latitude=latitude,
        longitude=longitude,
        start_date=start_date,
        end_date=end_date,
        chunk_days=chunk_days,
        client=client,
    )
    if not rows:
        return pd.DataFrame(columns=DATAFRAME_COLUMNS)
    return pd.DataFrame(rows, columns=DATAFRAME_COLUMNS)


def _atomic_save_joblib(bundle: dict[str, Any], target_path: Path) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=str(target_path.parent),
            prefix=f".{target_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = tmp_file.name
            joblib.dump(bundle, tmp_file)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        try:
            os.chmod(tmp_path, 0o644)
        except OSError:
            pass
        os.replace(tmp_path, target_path)
    except Exception:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise


def _atomic_backup_file(source_path: Path, backup_path: Path) -> None:
    """Atomically copy an existing artifact to backup_path with 0644 permissions."""
    backup_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=str(backup_path.parent),
            prefix=f".{backup_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = tmp_file.name
            with source_path.open("rb") as src_file:
                shutil.copyfileobj(src_file, tmp_file)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        try:
            os.chmod(tmp_path, 0o644)
        except OSError:
            pass
        os.replace(tmp_path, backup_path)
    except Exception:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise


def load_training_history(
    history_path: Path | str | None = None,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    """Load recorded training runs (most recent last unless sliced)."""
    target_path = Path(history_path) if history_path is not None else settings.training_history_path
    if not target_path.exists():
        return []
    try:
        with target_path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, list):
            return []
        entries = [item for item in data if isinstance(item, dict)]
        if limit is not None and limit > 0:
            return entries[-limit:]
        return entries
    except (OSError, ValueError) as exc:
        logger.warning("Could not read training history at %s: %s", target_path, exc)
        return []


def append_training_history(
    entry: dict[str, Any],
    history_path: Path | str | None = None,
    max_entries: int = MAX_TRAINING_HISTORY_ENTRIES,
) -> None:
    target_path = Path(history_path) if history_path is not None else settings.training_history_path
    history = load_training_history(target_path)
    history.append(entry)
    if max_entries > 0 and len(history) > max_entries:
        history = history[-max_entries:]
    atomic_write_json(target_path, history, indent=2)


def _evaluate_promotion(
    *,
    model_path: Path,
    challenger_mae: float,
    baseline_mae: float,
    val_df: pd.DataFrame,
    y_val: pd.Series,
    force_promote: bool,
) -> tuple[bool, str, float | None, float | None]:
    """Decide whether the challenger should replace the existing champion model."""
    if force_promote:
        return True, "force_promoted", None, None

    beats_baseline = challenger_mae < baseline_mae

    if not model_path.exists():
        if beats_baseline:
            return True, "initial_model_beats_baseline", None, None
        return False, "rejected_worse_than_persistence_baseline", None, None

    try:
        champ_bundle = joblib.load(model_path)
    except Exception as exc:
        logger.warning("Existing champion artifact at %s could not be loaded: %s", model_path, exc)
        if beats_baseline:
            return True, "promoted_replacing_unloadable_champion", None, None
        return False, "rejected_worse_than_persistence_baseline", None, None

    if not beats_baseline:
        stored_mae = (
            float(champ_bundle["mae"])
            if isinstance(champ_bundle, dict) and champ_bundle.get("mae") is not None
            else None
        )
        stored_rmse = (
            float(champ_bundle["rmse"])
            if isinstance(champ_bundle, dict) and champ_bundle.get("rmse") is not None
            else None
        )
        return False, "rejected_worse_than_persistence_baseline", stored_mae, stored_rmse

    champ_model = champ_bundle["model"] if isinstance(champ_bundle, dict) and "model" in champ_bundle else champ_bundle
    champ_features: list[str] = (
        [str(c) for c in champ_bundle["feature_columns"]]
        if isinstance(champ_bundle, dict) and isinstance(champ_bundle.get("feature_columns"), list)
        else []
    )
    same_schema = champ_features == FEATURE_COLUMNS

    if champ_features and all(col in val_df.columns for col in champ_features):
        try:
            champ_preds = champ_model.predict(val_df[champ_features])
            champ_mae = float(mean_absolute_error(y_val, champ_preds))
            champ_rmse = float(math.sqrt(mean_squared_error(y_val, champ_preds)))
            if challenger_mae < champ_mae:
                reason = "promoted_beats_champion" if same_schema else "promoted_feature_upgrade_beats_champion"
                return True, reason, round(champ_mae, 3), round(champ_rmse, 3)
            if challenger_mae <= champ_mae * PROMOTION_MAE_TOLERANCE:
                reason = (
                    "promoted_within_tolerance"
                    if same_schema
                    else "promoted_feature_upgrade_within_tolerance"
                )
                return True, reason, round(champ_mae, 3), round(champ_rmse, 3)
            return False, "rejected_regressed_vs_champion", round(champ_mae, 3), round(champ_rmse, 3)
        except Exception as exc:
            logger.warning("Could not evaluate champion on validation split: %s", exc)

    stored_mae = (
        float(champ_bundle["mae"])
        if isinstance(champ_bundle, dict) and champ_bundle.get("mae") is not None
        else None
    )
    stored_rmse = (
        float(champ_bundle["rmse"])
        if isinstance(champ_bundle, dict) and champ_bundle.get("rmse") is not None
        else None
    )
    if stored_mae is not None:
        if challenger_mae <= stored_mae * PROMOTION_MAE_TOLERANCE:
            return True, "promoted_feature_upgrade_within_tolerance", round(stored_mae, 3), stored_rmse
        return False, "rejected_regressed_vs_stored_champion_mae", round(stored_mae, 3), stored_rmse

    return True, "promoted_feature_upgrade_beats_baseline", None, None


# ── Training Pipeline ──

def train_model(
    days_back: int = DEFAULT_DAYS_BACK,
    fast: bool = False,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
    skip_fetch: bool = False,
    json_path: Path | str | None = None,
    force_promote: bool = False,
    model_path: Path | str | None = None,
    training_history_path: Path | str | None = None,
) -> dict[str, object]:
    """Update (optional) and load weather JSON data, train XGBoost, and gate promotion."""
    resolved_json_path = Path(json_path) if json_path is not None else settings.weather_data_path
    resolved_model_path = Path(model_path) if model_path is not None else settings.model_path
    resolved_history_path = (
        Path(training_history_path)
        if training_history_path is not None
        else settings.training_history_path
    )

    effective_days_back = (
        (min(days_back, FAST_DAYS_BACK) if days_back != DEFAULT_DAYS_BACK else FAST_DAYS_BACK)
        if fast
        else days_back
    )
    target_slugs = FAST_TRAINING_DISTRICTS if fast else tuple(d.slug for d in DISTRICTS)

    if not skip_fetch:
        logger.info(
            "Updating weather JSON store at %s (days_back=%d, chunk=%dd, districts=%d)%s",
            resolved_json_path,
            effective_days_back,
            chunk_days,
            len(target_slugs),
            " [fast bootstrap]" if fast else "",
        )
        update_weather_store(
            json_path=resolved_json_path,
            target_slugs=target_slugs,
            days_back=effective_days_back,
            chunk_days=chunk_days,
        )
    else:
        logger.info("Skipping fetch; loading training data directly from %s", resolved_json_path)

    district_frames, store_meta = load_district_dataframes(
        json_path=resolved_json_path,
        target_slugs=target_slugs,
    )
    if not district_frames:
        raise RuntimeError(f"No historical weather data available in JSON store {resolved_json_path}")

    frames: list[pd.DataFrame] = []
    used_slugs: list[str] = []
    for slug, (info, raw_df) in district_frames.items():
        if raw_df.empty:
            continue
        feat_df = build_feature_frame(raw_df, info["latitude"], info["longitude"])
        feat_df["district_slug"] = slug
        frames.append(feat_df)
        used_slugs.append(slug)

    if not frames:
        raise RuntimeError("No valid district frames available after loading JSON store")

    dataset = pd.concat(frames, ignore_index=True)
    dataset = dataset.dropna(subset=FEATURE_COLUMNS + ["temperature_2m"]).copy()
    if len(dataset) < 10:
        raise RuntimeError(f"Insufficient training samples ({len(dataset)}) after feature engineering")

    dataset["time_dt"] = pd.to_datetime(dataset["time"])
    dataset = dataset.sort_values(["time_dt", "district_slug"]).reset_index(drop=True)

    # Strictly chronological 80/20 split (snap to timestamp boundary to keep hours intact)
    split_idx = int(len(dataset) * 0.8)
    boundary_ts = dataset.iloc[split_idx]["time_dt"]
    snapped_idx = int((dataset["time_dt"] < boundary_ts).sum())
    if 0 < snapped_idx < len(dataset):
        split_idx = snapped_idx

    train_df = dataset.iloc[:split_idx]
    val_df = dataset.iloc[split_idx:]
    if train_df.empty or val_df.empty:
        raise RuntimeError("Chronological split produced an empty train or validation partition")

    X_train = train_df[FEATURE_COLUMNS]
    y_train = train_df["temperature_2m"]
    X_val = val_df[FEATURE_COLUMNS]
    y_val = val_df["temperature_2m"]

    date_range = {
        "start": dataset["time_dt"].min().date().isoformat(),
        "end": dataset["time_dt"].max().date().isoformat(),
    }
    json_records = int(store_meta.get("total_records", 0))

    logger.info(
        "Training XGBRegressor (%d features) on %d samples (validating on %d samples, %s -> %s)...",
        len(FEATURE_COLUMNS),
        len(X_train),
        len(X_val),
        date_range["start"],
        date_range["end"],
    )

    if fast:
        model = XGBRegressor(
            n_estimators=140,
            max_depth=5,
            learning_rate=0.07,
            min_child_weight=3,
            reg_alpha=0.05,
            reg_lambda=1.0,
            subsample=0.85,
            colsample_bytree=0.85,
            objective="reg:squarederror",
            random_state=42,
            n_jobs=2,
            early_stopping_rounds=20,
        )
    else:
        model = XGBRegressor(
            n_estimators=500,
            learning_rate=0.04,
            max_depth=6,
            min_child_weight=5,
            reg_alpha=0.1,
            reg_lambda=1.5,
            subsample=0.85,
            colsample_bytree=0.85,
            objective="reg:squarederror",
            random_state=42,
            n_jobs=2,
            early_stopping_rounds=30,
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

    promoted, promotion_reason, champion_mae, champion_rmse = _evaluate_promotion(
        model_path=resolved_model_path,
        challenger_mae=mae,
        baseline_mae=baseline_mae,
        val_df=val_df,
        y_val=y_val,
        force_promote=force_promote,
    )

    logger.info(
        "Open-Meteo 24h Baseline MAE: %.3f °C | RMSE: %.3f °C",
        baseline_mae,
        baseline_rmse,
    )
    logger.info(
        "XGBoost ML Validation    MAE: %.3f °C | RMSE: %.3f °C (MAE %+.2f%%, RMSE %+.2f%%) | promoted=%s (%s)",
        mae,
        rmse,
        mae_improvement_pct,
        rmse_improvement_pct,
        promoted,
        promotion_reason,
    )

    bundle: dict[str, object] = {
        "model": model,
        "model_name": "XGBoost 24h Sri Lanka Temp Regressor",
        "feature_columns": list(FEATURE_COLUMNS),
        "trained_at": trained_at,
        "mae": round(mae, 3),
        "rmse": round(rmse, 3),
        "baseline_mae": round(baseline_mae, 3),
        "baseline_rmse": round(baseline_rmse, 3),
        "champion_mae": champion_mae,
        "champion_rmse": champion_rmse,
        "mae_improvement_pct": mae_improvement_pct,
        "rmse_improvement_pct": rmse_improvement_pct,
        "improvement_pct": mae_improvement_pct,
        "dataset_source": "Open-Meteo ERA5 Historical Archive (JSON Store)",
        "json_path": str(resolved_json_path),
        "json_records": json_records,
        "promoted": promoted,
        "promotion_reason": promotion_reason,
        "days_back": effective_days_back,
        "sample_count": int(len(dataset)),
        "districts_used": used_slugs,
        "date_range": date_range,
    }

    if promoted:
        resolved_model_path.parent.mkdir(parents=True, exist_ok=True)
        if resolved_model_path.exists():
            backup_path = resolved_model_path.with_name(
                f"{resolved_model_path.stem}.prev{resolved_model_path.suffix}"
            )
            _atomic_backup_file(resolved_model_path, backup_path)
            logger.info("Atomically backed up previous champion model to %s", backup_path)

        _atomic_save_joblib(bundle, resolved_model_path)
        logger.info("Atomically saved promoted model artifact to %s", resolved_model_path)

        if settings.database_url_unpooled or settings.database_url:
            try:
                asyncio.run(
                    neon_db.record_model_run(
                        model_name=str(bundle["model_name"]),
                        mae=mae,
                        rmse=rmse,
                        sample_count=int(len(dataset)),
                        districts_used=used_slugs,
                        artifact_path=str(resolved_model_path),
                    )
                )
                logger.info("Recorded training run metadata in Neon model_runs table")
            except Exception as exc:
                logger.warning("Could not record model run in Neon Postgres: %s", exc)
        else:
            logger.info("DATABASE_URL not set; skipping Neon model_runs insert")

        if settings.mongodb_uri:
            try:
                recorded = record_model_run_sync(
                    model_name=str(bundle["model_name"]),
                    mae=mae,
                    rmse=rmse,
                    sample_count=int(len(dataset)),
                    districts_used=used_slugs,
                    artifact_path=str(resolved_model_path),
                    baseline_mae=baseline_mae,
                    baseline_rmse=baseline_rmse,
                    feature_count=len(FEATURE_COLUMNS),
                    promoted=promoted,
                    promotion_reason=promotion_reason,
                )
                if recorded:
                    logger.info("Recorded training run metadata in MongoDB Atlas model_runs collection")
            except Exception as exc:
                logger.warning("Could not record model run in MongoDB Atlas: %s", exc)
    else:
        logger.info(
            "Challenger rejected (%s); keeping existing artifact at %s untouched",
            promotion_reason,
            resolved_model_path,
        )

    history_entry: dict[str, Any] = {
        "timestamp": trained_at,
        "promoted": promoted,
        "reason": promotion_reason,
        "mae": round(mae, 3),
        "rmse": round(rmse, 3),
        "baseline_mae": round(baseline_mae, 3),
        "baseline_rmse": round(baseline_rmse, 3),
        "champion_mae": champion_mae,
        "champion_rmse": champion_rmse,
        "mae_improvement_pct": mae_improvement_pct,
        "rmse_improvement_pct": rmse_improvement_pct,
        "sample_count": int(len(dataset)),
        "json_records": json_records,
        "districts_used": used_slugs,
        "date_range": date_range,
        "feature_count": len(FEATURE_COLUMNS),
        "fast": fast,
        "skip_fetch": skip_fetch,
        "force_promote": force_promote,
    }
    try:
        append_training_history(history_entry, history_path=resolved_history_path)
    except Exception as exc:
        logger.warning("Could not append training history to %s: %s", resolved_history_path, exc)

    return bundle


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Train the Sri Lanka 24h XGBoost temperature model from the persistent JSON store.",
    )
    parser.add_argument(
        "--skip-fetch",
        action="store_true",
        help="Train strictly from the existing local JSON weather store without fetching Open-Meteo.",
    )
    parser.add_argument(
        "--json-path",
        type=str,
        default=None,
        help="Override path to the persistent weather history JSON file.",
    )
    parser.add_argument(
        "--days-back",
        type=int,
        default=DEFAULT_DAYS_BACK,
        help=f"Number of historical days to maintain/fetch (default: {DEFAULT_DAYS_BACK}).",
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
        "--force-promote",
        action="store_true",
        help="Promote the newly trained model even if champion/challenger gate would reject it.",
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
            skip_fetch=args.skip_fetch,
            json_path=args.json_path,
            force_promote=args.force_promote,
        )
    except Exception as exc:
        if args.allow_fallback:
            logger.warning("Bootstrap training skipped (%s); API will start in baseline fallback", exc)
            sys.exit(0)
        raise
