from __future__ import annotations

import asyncio
import dataclasses
import inspect
import json
import math
import os
import stat
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]

import httpx
import joblib
import numpy as np
import pandas as pd

from app import config, main, mongo_db, services, train, weather_data_store, weekly_retrain
from app.auth import create_access_token
from app.ml_model import FEATURE_COLUMNS, WeatherMLModel, build_feature_frame


# ── Test Data Builders ──

def _make_hourly_records(
    start_day: date,
    num_days: int,
    *,
    base_temp: float = 27.0,
    phase: float = 0.0,
) -> list[dict[str, object]]:
    records: list[dict[str, object]] = []
    for day_offset in range(num_days):
        current_day = start_day + timedelta(days=day_offset)
        for hour in range(24):
            ts = f"{current_day.isoformat()}T{hour:02d}:00"
            diurnal = 3.5 * math.sin(2.0 * math.pi * (hour - 6) / 24.0)
            seasonal = 1.2 * math.sin(2.0 * math.pi * (day_offset + phase) / 30.0)
            temp = round(base_temp + diurnal + seasonal, 2)
            humidity = round(75.0 - 10.0 * math.sin(2.0 * math.pi * (hour - 6) / 24.0), 1)
            wind = round(8.0 + 3.0 * math.cos(2.0 * math.pi * hour / 24.0), 1)
            pressure = round(1011.0 + 1.5 * math.sin(2.0 * math.pi * hour / 12.0), 1)
            precip = round(max(0.0, math.sin(day_offset + hour / 6.0) * 1.5), 2)
            records.append(
                {
                    "time": ts,
                    "temperature_2m": temp,
                    "relative_humidity_2m": humidity,
                    "wind_speed_10m": wind,
                    "surface_pressure": pressure,
                    "precipitation": precip,
                }
            )
    return records


def _records_to_open_meteo_payload(records: list[dict[str, object]]) -> dict[str, object]:
    return {
        "hourly": {
            "time": [r["time"] for r in records],
            "temperature_2m": [r["temperature_2m"] for r in records],
            "relative_humidity_2m": [r["relative_humidity_2m"] for r in records],
            "wind_speed_10m": [r["wind_speed_10m"] for r in records],
            "surface_pressure": [r["surface_pressure"] for r in records],
            "precipitation": [r["precipitation"] for r in records],
        }
    }


def _make_fake_http_client(
    records_by_day: dict[str, dict[str, object]] | None = None,
    call_log: list[dict[str, object]] | None = None,
) -> MagicMock:
    client = MagicMock(spec=httpx.Client)

    def _get(url: str, params: dict[str, object]) -> MagicMock:
        if call_log is not None:
            call_log.append({"url": url, "params": dict(params)})
        start_dt = date.fromisoformat(str(params["start_date"]))
        end_dt = date.fromisoformat(str(params["end_date"]))
        lat = float(params["latitude"])
        num_days = (end_dt - start_dt).days + 1
        rows = _make_hourly_records(start_dt, num_days, base_temp=24.0 + (lat % 3.0))
        if records_by_day is not None:
            for r in rows:
                records_by_day[str(r["time"])] = r
        resp = MagicMock()
        resp.raise_for_status = MagicMock()
        resp.json = MagicMock(return_value=_records_to_open_meteo_payload(rows))
        return resp

    client.get.side_effect = _get
    return client


def _build_dummy_store(
    json_path: Path,
    slugs: tuple[str, ...] = ("colombo", "kandy"),
    num_days: int = 12,
    end_dt: date | None = None,
) -> Path:
    resolved_end = end_dt or (date.today() - timedelta(days=2))
    start_dt = resolved_end - timedelta(days=num_days - 1)
    districts: dict[str, object] = {}
    total = 0
    for idx, slug in enumerate(slugs):
        recs = _make_hourly_records(start_dt, num_days, base_temp=26.5 - idx * 3.0, phase=idx * 4.0)
        districts[slug] = {
            "name": slug.title(),
            "latitude": 6.9271 + idx * 0.3,
            "longitude": 79.8612 + idx * 0.5,
            "records": recs,
        }
        total += len(recs)
    payload = {
        "schema_version": 1,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "timezone": "Asia/Colombo",
        "total_records": total,
        "date_range": {"start": start_dt.isoformat(), "end": resolved_end.isoformat()},
        "districts": districts,
    }
    weather_data_store.atomic_write_json(json_path, payload)
    return json_path


class _ConstantOffsetModel:
    def __init__(self, offset: float = 0.0, feature_col: str = "temp_lag_24h") -> None:
        self.offset = offset
        self.feature_col = feature_col

    def predict(self, X: pd.DataFrame) -> np.ndarray:
        if self.feature_col in X.columns:
            return X[self.feature_col].to_numpy(dtype=float) + self.offset
        return np.full(len(X), 27.0 + self.offset, dtype=float)


class _NonFiniteModel:
    def predict(self, X: pd.DataFrame) -> np.ndarray:
        vals = np.full(len(X), 25.0, dtype=float)
        if len(vals) >= 3:
            vals[0] = float("nan")
            vals[1] = float("inf")
            vals[2] = float("-inf")
        return vals


def _assert_mode_0644_if_posix(tc: unittest.TestCase, path: Path) -> None:
    if os.name == "posix":
        mode = stat.S_IMODE(path.stat().st_mode)
        tc.assertEqual(mode, 0o644, f"Expected 0644 on {path}, got {oct(mode)}")


# ── 1. JSON Store Tests ──

class TestWeatherDataStore(unittest.TestCase):
    def test_create_incremental_append_dedupe_sort_and_invalid_filter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            json_path = Path(tmp) / "weather_history.json"
            end_initial = date(2026, 12, 10)
            calls: list[dict[str, object]] = []
            fake_client = _make_fake_http_client(call_log=calls)

            store = weather_data_store.update_weather_store(
                json_path=json_path,
                target_slugs=("colombo",),
                days_back=4,
                end_dt=end_initial,
                max_history_days=30,
                client=fake_client,
            )

            self.assertTrue(json_path.exists())
            _assert_mode_0644_if_posix(self, json_path)
            self.assertEqual(store["schema_version"], 1)
            # Exact inclusive days_back=4 window: 2026-12-07 .. 2026-12-10
            self.assertEqual(store["date_range"]["start"], "2026-12-07")
            self.assertEqual(store["date_range"]["end"], end_initial.isoformat())
            self.assertEqual(store["total_records"], 4 * 24)
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["params"]["start_date"], "2026-12-07")
            self.assertEqual(calls[0]["params"]["end_date"], "2026-12-10")

            # Inject duplicate (last write wins), unsorted, malformed ISO, and invalid rows
            recs = store["districts"]["colombo"]["records"]
            dup_row = dict(recs[0])
            dup_row["temperature_2m"] = 99.5
            recs.reverse()
            recs.extend(
                [
                    dup_row,
                    {"time": None, "temperature_2m": 25.0},
                    {"time": "not-a-date-at-all", "temperature_2m": 25.0},
                    {"time": "2026-13-45T00:00", "temperature_2m": 25.0},
                    {"time": "2026-12-08T00:00", "temperature_2m": None},
                    {"time": "2026-12-08T01:00", "temperature_2m": float("nan")},
                    {"time": "2026-12-08T02:00", "temperature_2m": "bad"},
                    {"time": "2026-12-08T03:00", "temperature_2m": True},
                    "not-a-dict",
                ]
            )
            weather_data_store.atomic_write_json(json_path, store)

            # Incremental update adds only the 2 newly elapsed days
            calls.clear()
            end_next = date(2026, 12, 12)
            updated = weather_data_store.update_weather_store(
                json_path=json_path,
                target_slugs=("colombo",),
                days_back=6,
                end_dt=end_next,
                max_history_days=30,
                client=fake_client,
            )

            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["params"]["start_date"], "2026-12-11")
            self.assertEqual(calls[0]["params"]["end_date"], "2026-12-12")

            final_recs = updated["districts"]["colombo"]["records"]
            timestamps = [r["time"] for r in final_recs]
            self.assertEqual(timestamps, sorted(set(timestamps)))
            self.assertNotIn("not-a-date-at-all", timestamps)
            self.assertNotIn("2026-13-45T00:00", timestamps)
            self.assertTrue(all(isinstance(r["temperature_2m"], float) and math.isfinite(r["temperature_2m"]) for r in final_recs))
            # Check that a real duplicate was deduplicated and invalid rows were dropped
            self.assertEqual(final_recs[0]["temperature_2m"], 99.5)

            # Ensure no leftover .tmp files remain
            tmp_files = list(Path(tmp).glob("*.tmp"))
            self.assertEqual(tmp_files, [])

    def test_corrupt_json_and_invalid_schema_create_backup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            json_path = tmp_dir / "weather_history.json"
            json_path.write_text("{not valid json", encoding="utf-8")

            store = weather_data_store.load_weather_store(json_path)
            self.assertEqual(store["districts"], {})
            self.assertFalse(json_path.exists())
            backups = list(tmp_dir.glob("weather_history.json.corrupt.*"))
            self.assertEqual(len(backups), 1)
            _assert_mode_0644_if_posix(self, backups[0])
            self.assertEqual(backups[0].read_text(encoding="utf-8"), "{not valid json")

            # Also verify invalid root schema is backed up
            json_path.write_text('{"foo": "bar"}', encoding="utf-8")
            store2 = weather_data_store.load_weather_store(json_path)
            self.assertEqual(store2["districts"], {})
            self.assertFalse(json_path.exists())
            self.assertGreaterEqual(len(list(tmp_dir.glob("weather_history.json.corrupt.*"))), 1)

    def test_retention_pruning(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            json_path = Path(tmp) / "weather_history.json"
            end_dt = date(2026, 12, 20)
            old_recs = _make_hourly_records(end_dt - timedelta(days=20), 21)
            seed = {
                "schema_version": 1,
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "timezone": "Asia/Colombo",
                "total_records": len(old_recs),
                "date_range": {"start": old_recs[0]["time"][:10], "end": end_dt.isoformat()},
                "districts": {
                    "colombo": {
                        "name": "Colombo",
                        "latitude": 6.9271,
                        "longitude": 79.8612,
                        "records": old_recs,
                    }
                },
            }
            weather_data_store.atomic_write_json(json_path, seed)
            fake_client = _make_fake_http_client()

            updated = weather_data_store.update_weather_store(
                json_path=json_path,
                target_slugs=("colombo",),
                days_back=5,
                end_dt=end_dt,
                max_history_days=7,
                client=fake_client,
            )
            fake_client.get.assert_not_called()
            self.assertEqual(updated["date_range"]["start"], (end_dt - timedelta(days=6)).isoformat())
            self.assertEqual(updated["date_range"]["end"], end_dt.isoformat())
            self.assertEqual(updated["total_records"], 7 * 24)


# ── 2. Feature Engineering & Leakage Tests ──

class TestFeatureEngineeringAndInference(unittest.TestCase):
    def test_services_requests_past_days_3(self) -> None:
        source = inspect.getsource(services._fetch_open_meteo_forecast)
        self.assertIn('"past_days": 3', source)
        self.assertNotIn('"past_days": 2', source)

    def test_feature_columns_deterministic_and_leak_free(self) -> None:
        self.assertEqual(len(FEATURE_COLUMNS), 23)
        recs = _make_hourly_records(date(2026, 12, 1), 6)
        df_a = pd.DataFrame(recs)
        df_b = pd.DataFrame(recs)

        # Mutate the last 24 rows (future relative to earlier indices)
        target_start = 72
        for idx in range(target_start, len(df_b)):
            df_b.loc[idx, "temperature_2m"] = 50.0 + idx
            df_b.loc[idx, "relative_humidity_2m"] = 10.0
            df_b.loc[idx, "surface_pressure"] = 990.0
            df_b.loc[idx, "precipitation"] = 42.0

        feat_a = build_feature_frame(df_a, 6.9271, 79.8612)
        feat_b = build_feature_frame(df_b, 6.9271, 79.8612)

        # Check all 23 features for the next 24h window are identical despite future mutations
        pd.testing.assert_frame_equal(
            feat_a.iloc[target_start : target_start + 24][FEATURE_COLUMNS].reset_index(drop=True),
            feat_b.iloc[target_start : target_start + 24][FEATURE_COLUMNS].reset_index(drop=True),
        )
        # Verify exact lag math for one index
        i = 80
        self.assertAlmostEqual(
            feat_a.loc[i, "temp_delta_24h_to_48h"],
            df_a.loc[i - 24, "temperature_2m"] - df_a.loc[i - 48, "temperature_2m"],
        )
        self.assertAlmostEqual(
            feat_a.loc[i, "pressure_delta_24h_to_48h"],
            df_a.loc[i - 24, "surface_pressure"] - df_a.loc[i - 48, "surface_pressure"],
        )
        self.assertFalse(feat_a.iloc[target_start : target_start + 24][FEATURE_COLUMNS].isna().any().any())

    def test_predict_24h_no_nans_even_with_missing_lag_values(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            model_path = Path(tmp) / "weather_model.joblib"
            bundle = {
                "model": _ConstantOffsetModel(offset=0.5),
                "feature_columns": list(FEATURE_COLUMNS),
                "mae": 0.4,
            }
            joblib.dump(bundle, model_path)
            wrapper = WeatherMLModel(model_path=model_path)
            self.assertTrue(wrapper.load())

            recs = _make_hourly_records(date(2026, 12, 1), 5)
            df = pd.DataFrame(recs)
            df.loc[50:55, "relative_humidity_2m"] = np.nan
            df.loc[20:22, "surface_pressure"] = np.nan
            target_indices = list(range(72, 96))

            preds = wrapper.predict_24h(df, target_indices, 6.9271, 79.8612)
            self.assertEqual(len(preds), 24)
            self.assertTrue(all(isinstance(p, float) and math.isfinite(p) for p in preds))

    def test_predict_24h_non_finite_output_falls_back_to_baseline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            model_path = Path(tmp) / "weather_model.joblib"
            joblib.dump(
                {
                    "model": _NonFiniteModel(),
                    "feature_columns": list(FEATURE_COLUMNS),
                    "mae": 0.5,
                },
                model_path,
            )
            wrapper = WeatherMLModel(model_path=model_path)
            self.assertTrue(wrapper.load())

            df = pd.DataFrame(_make_hourly_records(date(2026, 12, 1), 5))
            target_indices = list(range(72, 96))
            preds = wrapper.predict_24h(df, target_indices, 6.9271, 79.8612)
            self.assertEqual(len(preds), 24)
            self.assertEqual(preds[0], round(float(df.iloc[72]["temperature_2m"]), 2))
            self.assertEqual(preds[1], round(float(df.iloc[73]["temperature_2m"]), 2))
            self.assertEqual(preds[2], round(float(df.iloc[74]["temperature_2m"]), 2))
            self.assertEqual(preds[3], 25.0)


# ── 3. Training Strictly From JSON Tests ──

class TestTrainingFromJson(unittest.TestCase):
    def test_skip_fetch_makes_zero_http_calls_and_saves_history(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            json_path = _build_dummy_store(tmp_dir / "weather_history.json", slugs=("colombo", "kandy"), num_days=14)
            model_path = tmp_dir / "weather_model.joblib"
            history_path = tmp_dir / "training_history.json"

            patched_settings = dataclasses.replace(
                config.settings,
                database_url=None,
                database_url_unpooled=None,
            )
            with (
                patch("app.train.FAST_TRAINING_DISTRICTS", ("colombo", "kandy")),
                patch("app.weather_data_store.httpx.Client") as mock_http,
                patch.object(train, "settings", patched_settings),
            ):
                bundle = train.train_model(
                    fast=True,
                    skip_fetch=True,
                    json_path=json_path,
                    model_path=model_path,
                    training_history_path=history_path,
                    force_promote=True,
                )

            mock_http.assert_not_called()
            self.assertTrue(model_path.exists())
            self.assertTrue(history_path.exists())
            _assert_mode_0644_if_posix(self, model_path)
            _assert_mode_0644_if_posix(self, history_path)
            self.assertEqual(bundle["feature_columns"], FEATURE_COLUMNS)
            self.assertTrue(bundle["promoted"])
            self.assertEqual(bundle["promotion_reason"], "force_promoted")
            history = json.loads(history_path.read_text(encoding="utf-8"))
            self.assertEqual(len(history), 1)
            self.assertTrue(history[0]["skip_fetch"])
            self.assertEqual(history[0]["feature_count"], 23)


# ── 4. Champion / Challenger Promotion Gate Tests ──

class TestPromotionGate(unittest.TestCase):
    def _sample_val(self) -> tuple[pd.DataFrame, pd.Series]:
        recs = _make_hourly_records(date(2026, 12, 1), 6)
        feat = build_feature_frame(pd.DataFrame(recs), 6.9271, 79.8612).dropna(
            subset=FEATURE_COLUMNS + ["temperature_2m"]
        )
        return feat, feat["temperature_2m"]

    def test_initial_model_promotes_only_if_beats_baseline(self) -> None:
        val_df, y_val = self._sample_val()
        with tempfile.TemporaryDirectory() as tmp:
            missing_model = Path(tmp) / "missing.joblib"
            ok, reason, _, _ = train._evaluate_promotion(
                model_path=missing_model,
                challenger_mae=0.5,
                baseline_mae=0.8,
                val_df=val_df,
                y_val=y_val,
                force_promote=False,
            )
            self.assertTrue(ok)
            self.assertEqual(reason, "initial_model_beats_baseline")

            bad_ok, bad_reason, _, _ = train._evaluate_promotion(
                model_path=missing_model,
                challenger_mae=0.9,
                baseline_mae=0.8,
                val_df=val_df,
                y_val=y_val,
                force_promote=False,
            )
            self.assertFalse(bad_ok)
            self.assertEqual(bad_reason, "rejected_worse_than_persistence_baseline")

    def test_champion_comparison_tolerance_rejection_and_force(self) -> None:
        val_df, _y_raw = self._sample_val()
        # Align y_val to temp_lag_24h so a 15-feature legacy champion predicting
        # temp_lag_24h + 1.0 has an exact validation MAE of 1.000 °C.
        y_val = val_df["temp_lag_24h"]
        with tempfile.TemporaryDirectory() as tmp:
            model_path = Path(tmp) / "weather_model.joblib"
            legacy_features = FEATURE_COLUMNS[:15]
            legacy_champ = {
                "model": _ConstantOffsetModel(offset=1.0, feature_col="temp_lag_24h"),
                "feature_columns": legacy_features,
                "mae": 1.0,
                "rmse": 1.0,
            }
            joblib.dump(legacy_champ, model_path)

            # Better than champion (0.8 < 1.0) and baseline (1.2) -> promote
            ok, reason, champ_mae, _ = train._evaluate_promotion(
                model_path=model_path,
                challenger_mae=0.8,
                baseline_mae=1.2,
                val_df=val_df,
                y_val=y_val,
                force_promote=False,
            )
            self.assertTrue(ok)
            self.assertEqual(reason, "promoted_feature_upgrade_beats_champion")
            self.assertAlmostEqual(champ_mae or 0.0, 1.0, places=3)

            # Within 2% tolerance (1.01 <= 1.02) -> promote
            tol_ok, tol_reason, _, _ = train._evaluate_promotion(
                model_path=model_path,
                challenger_mae=1.01,
                baseline_mae=1.2,
                val_df=val_df,
                y_val=y_val,
                force_promote=False,
            )
            self.assertTrue(tol_ok)
            self.assertEqual(tol_reason, "promoted_feature_upgrade_within_tolerance")

            # >2% worse than champion (1.05 > 1.02) -> reject
            rej_ok, rej_reason, _, _ = train._evaluate_promotion(
                model_path=model_path,
                challenger_mae=1.05,
                baseline_mae=1.2,
                val_df=val_df,
                y_val=y_val,
                force_promote=False,
            )
            self.assertFalse(rej_ok)
            self.assertEqual(rej_reason, "rejected_regressed_vs_champion")

            # Worse than baseline -> reject
            base_ok, base_reason, _, _ = train._evaluate_promotion(
                model_path=model_path,
                challenger_mae=1.25,
                baseline_mae=1.2,
                val_df=val_df,
                y_val=y_val,
                force_promote=False,
            )
            self.assertFalse(base_ok)
            self.assertEqual(base_reason, "rejected_worse_than_persistence_baseline")

            # Force promote bypasses gate
            force_ok, force_reason, _, _ = train._evaluate_promotion(
                model_path=model_path,
                challenger_mae=5.0,
                baseline_mae=1.2,
                val_df=val_df,
                y_val=y_val,
                force_promote=True,
            )
            self.assertTrue(force_ok)
            self.assertEqual(force_reason, "force_promoted")

    def test_promotion_creates_prev_backup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            json_path = _build_dummy_store(tmp_dir / "weather_history.json", slugs=("colombo", "kandy"), num_days=14)
            model_path = tmp_dir / "weather_model.joblib"
            history_path = tmp_dir / "training_history.json"

            sentinel = {"model": _ConstantOffsetModel(offset=10.0), "feature_columns": list(FEATURE_COLUMNS), "mae": 10.0}
            joblib.dump(sentinel, model_path)

            patched_settings = dataclasses.replace(
                config.settings,
                database_url=None,
                database_url_unpooled=None,
            )
            with (
                patch("app.train.FAST_TRAINING_DISTRICTS", ("colombo", "kandy")),
                patch.object(train, "settings", patched_settings),
            ):
                bundle = train.train_model(
                    fast=True,
                    skip_fetch=True,
                    json_path=json_path,
                    model_path=model_path,
                    training_history_path=history_path,
                    force_promote=True,
                )

            backup_path = tmp_dir / "weather_model.prev.joblib"
            self.assertTrue(bundle["promoted"])
            self.assertTrue(backup_path.exists())
            _assert_mode_0644_if_posix(self, model_path)
            _assert_mode_0644_if_posix(self, backup_path)
            backed_up = joblib.load(backup_path)
            self.assertEqual(backed_up["mae"], 10.0)


# ── 5. Hot-Reload Tests ──

class TestModelHotReload(unittest.TestCase):
    def test_hot_reloads_when_mtime_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            model_path = Path(tmp) / "weather_model.joblib"
            joblib.dump(
                {
                    "model": _ConstantOffsetModel(offset=0.0),
                    "feature_columns": list(FEATURE_COLUMNS),
                    "model_name": "Model-V1",
                    "mae": 0.9,
                },
                model_path,
            )
            wrapper = WeatherMLModel(model_path=model_path)
            self.assertTrue(wrapper.load())
            self.assertEqual(wrapper.metadata["model_name"], "Model-V1")

            # Overwrite artifact with new model and strictly newer mtime
            old_stat = model_path.stat()
            tmp_new = Path(tmp) / "weather_model.new.joblib"
            joblib.dump(
                {
                    "model": _ConstantOffsetModel(offset=2.0),
                    "feature_columns": list(FEATURE_COLUMNS),
                    "model_name": "Model-V2",
                    "mae": 0.6,
                },
                tmp_new,
            )
            os.replace(tmp_new, model_path)
            os.utime(model_path, ns=(old_stat.st_atime_ns, old_stat.st_mtime_ns + 2_000_000_000))

            meta = wrapper.metadata
            self.assertEqual(meta["model_name"], "Model-V2")
            self.assertEqual(meta["mae"], 0.6)


# ── 6. Weekly Retrain State & Scheduling Tests ──

class TestWeeklyRetrain(unittest.TestCase):
    def test_is_retrain_due_logic(self) -> None:
        now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)

        # Missing / never run -> due
        self.assertTrue(weekly_retrain.is_retrain_due(state=weekly_retrain._default_retrain_state(), now=now))

        # Recent success (next_run_at in future) -> not due
        recent_state = {
            "status": "promoted",
            "last_success_at": (now - timedelta(days=1)).isoformat(),
            "next_run_at": (now + timedelta(days=6)).isoformat(),
        }
        self.assertFalse(weekly_retrain.is_retrain_due(state=recent_state, now=now))

        # 7+ days elapsed -> due
        elapsed_state = {
            "status": "promoted",
            "last_success_at": (now - timedelta(days=8)).isoformat(),
            "next_run_at": (now - timedelta(hours=1)).isoformat(),
        }
        self.assertTrue(weekly_retrain.is_retrain_due(state=elapsed_state, now=now))

        # Error state always retries even if next_run_at is still in future
        error_state = {
            "status": "error",
            "last_success_at": (now - timedelta(days=1)).isoformat(),
            "next_run_at": (now + timedelta(days=6)).isoformat(),
            "last_error": "transient failure",
        }
        self.assertTrue(weekly_retrain.is_retrain_due(state=error_state, now=now))

    def test_error_preserves_last_success_and_next_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "retrain_state.json"
            prior_success = "2026-12-17T00:00:00+00:00"
            prior_next = "2026-12-24T00:00:00+00:00"
            weather_data_store.atomic_write_json(
                state_path,
                {
                    "last_run_at": prior_success,
                    "last_success_at": prior_success,
                    "next_run_at": prior_next,
                    "status": "promoted",
                    "last_error": None,
                    "last_result": {"mae": 0.8},
                },
            )

            with patch("app.weekly_retrain.train_model", side_effect=RuntimeError("boom")):
                with self.assertRaises(RuntimeError):
                    weekly_retrain.run_weekly_retrain_cycle(
                        fast=True,
                        skip_fetch=True,
                        state_path=state_path,
                    )

            saved = weekly_retrain.load_retrain_state(state_path)
            self.assertEqual(saved["status"], "error")
            self.assertEqual(saved["last_success_at"], prior_success)
            self.assertEqual(saved["next_run_at"], prior_next)
            self.assertIn("boom", saved["last_error"])
            self.assertFalse(weekly_retrain.is_retrain_running())

    def test_cycle_invalidates_redis_on_promotion(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            state_path = tmp_dir / "retrain_state.json"
            fake_redis = MagicMock()
            fake_redis.scan_iter.return_value = iter(["forecast:v1:colombo", "forecast:v1:kandy"])
            fake_redis.delete.return_value = 2

            fake_bundle = {
                "model_name": "XGB",
                "trained_at": datetime.now(timezone.utc).isoformat(),
                "promoted": True,
                "promotion_reason": "promoted_beats_champion",
                "mae": 0.75,
                "rmse": 1.0,
                "baseline_mae": 0.9,
                "baseline_rmse": 1.2,
                "feature_columns": list(FEATURE_COLUMNS),
                "sample_count": 1000,
                "json_records": 1200,
                "districts_used": ["colombo"],
                "date_range": {"start": "2026-12-01", "end": "2026-12-14"},
            }
            with patch("app.weekly_retrain.train_model", return_value=fake_bundle):
                outcome = weekly_retrain.run_weekly_retrain_cycle(
                    fast=True,
                    skip_fetch=True,
                    state_path=state_path,
                    redis_client=fake_redis,
                )

            self.assertEqual(outcome["status"], "promoted")
            self.assertEqual(outcome["cache_invalidated"], 2)
            _assert_mode_0644_if_posix(self, state_path)
            fake_redis.delete.assert_called_once_with("forecast:v1:colombo", "forecast:v1:kandy")

    def test_cross_process_flock_contention(self) -> None:
        if fcntl is None:
            self.skipTest("fcntl not available on this platform")
        with tempfile.TemporaryDirectory() as tmp:
            lock_path = Path(tmp) / ".retrain.lock"
            with lock_path.open("a+", encoding="utf-8") as fh:
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                try:
                    self.assertTrue(weekly_retrain.is_retrain_running(lock_path=lock_path))
                    with self.assertRaises(weekly_retrain.RetrainAlreadyRunningError):
                        weekly_retrain.run_weekly_retrain_cycle(
                            fast=True,
                            skip_fetch=True,
                            lock_path=lock_path,
                            state_path=Path(tmp) / "retrain_state.json",
                        )
                finally:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            self.assertFalse(weekly_retrain.is_retrain_running(lock_path=lock_path))


# ── 7. FastAPI Endpoint Tests ──

class TestFastApiEndpoints(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.transport = httpx.ASGITransport(app=main.app)
        self.token = create_access_token("admin")
        self.auth_headers = {"Authorization": f"Bearer {self.token}"}

    async def test_health_includes_json_and_schedule_metadata(self) -> None:
        async with httpx.AsyncClient(transport=self.transport, base_url="http://test") as client:
            with (
                patch.object(main.redis_cache, "ping", AsyncMock(return_value={"connected": False, "latency_ms": None, "error": None})),
                patch.object(main.neon_db, "ping", AsyncMock(return_value={"configured": False, "connected": False})),
                patch.object(main.neon_db, "get_latest_model_run", AsyncMock(return_value=None)),
            ):
                resp = await client.get("/health")

        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertIn("weather_data_json", body)
        self.assertIn("weekly_retrain", body)
        for key in ("enabled", "interval_days", "last_run_at", "last_success_at", "next_run_at", "status"):
            self.assertIn(key, body["weekly_retrain"])

    async def test_ml_endpoints_require_jwt_auth(self) -> None:
        async with httpx.AsyncClient(transport=self.transport, base_url="http://test") as client:
            r_status = await client.get("/api/ml/status")
            r_retrain = await client.post("/api/ml/retrain", json={"fast": True, "skip_fetch": True})
            r_bad_status = await client.get(
                "/api/ml/status",
                headers={"Authorization": "Bearer invalid.token"},
            )
            r_bad_retrain = await client.post(
                "/api/ml/retrain",
                headers={"Authorization": "Bearer invalid.token"},
                json={"fast": True},
            )

        self.assertEqual(r_status.status_code, 401)
        self.assertEqual(r_retrain.status_code, 401)
        self.assertEqual(r_bad_status.status_code, 401)
        self.assertEqual(r_bad_retrain.status_code, 401)

    async def test_ml_status_and_retrain_with_valid_token(self) -> None:
        mock_outcome = {
            "status": "promoted",
            "cache_invalidated": 5,
            "result": {"promoted": True, "mae": 0.78},
        }
        async with httpx.AsyncClient(transport=self.transport, base_url="http://test") as client:
            r_status = await client.get("/api/ml/status", headers=self.auth_headers)
            with patch.object(main, "_run_retrain_and_invalidate", AsyncMock(return_value=mock_outcome)) as mock_run:
                r_retrain = await client.post(
                    "/api/ml/retrain",
                    headers=self.auth_headers,
                    json={"fast": True, "skip_fetch": True, "force_promote": False},
                )

        self.assertEqual(r_status.status_code, 200)
        status_body = r_status.json()
        for key in ("model", "weather_data_json", "retrain_state", "weekly_retrain", "training_history"):
            self.assertIn(key, status_body)

        self.assertEqual(r_retrain.status_code, 200)
        self.assertEqual(r_retrain.json()["status"], "promoted")
        mock_run.assert_awaited_once_with(fast=True, skip_fetch=True, force_promote=False)

    async def test_ml_retrain_background_returns_202_and_busy_returns_409(self) -> None:
        started_event = asyncio.Event()
        release_event = asyncio.Event()

        def _blocking_cycle(**_kwargs: object) -> dict[str, object]:
            return {
                "status": "promoted",
                "cache_invalidated": 0,
                "result": {"promoted": False, "mae": 0.8},
            }

        async def _fake_to_thread(fn: object, *args: object, **kwargs: object) -> dict[str, object]:
            started_event.set()
            await release_event.wait()
            return _blocking_cycle(**kwargs)

        async with httpx.AsyncClient(transport=self.transport, base_url="http://test") as client:
            with patch.object(main.asyncio, "to_thread", side_effect=_fake_to_thread):
                resp = await client.post(
                    "/api/ml/retrain",
                    headers=self.auth_headers,
                    json={"fast": True, "skip_fetch": True, "background": True},
                )
                self.assertEqual(resp.status_code, 202)
                self.assertEqual(resp.json(), {"status": "started", "background": True})

                await asyncio.wait_for(started_event.wait(), timeout=2.0)

                busy = await client.post(
                    "/api/ml/retrain",
                    headers=self.auth_headers,
                    json={"fast": True, "skip_fetch": True, "background": True},
                )
                self.assertEqual(busy.status_code, 409)

                release_event.set()
                pending = list(main._retrain_background_tasks)
                if pending:
                    await asyncio.gather(*pending)

        self.assertFalse(main._retrain_async_lock.locked())

    async def test_ml_retrain_returns_409_when_busy(self) -> None:
        async with main._retrain_async_lock:
            async with httpx.AsyncClient(transport=self.transport, base_url="http://test") as client:
                resp = await client.post(
                    "/api/ml/retrain",
                    headers=self.auth_headers,
                    json={"fast": True, "skip_fetch": True},
                )
        self.assertEqual(resp.status_code, 409)


# ── 8. MongoDB Atlas M0 Integration Tests ──

class TestMongoDbIntegration(unittest.IsolatedAsyncioTestCase):
    def test_redact_mongo_error_strips_credentials(self) -> None:
        raw_uri = "mongodb+srv://alice:s3cr3tPass!@cluster0.example.mongodb.net/weathercast?retryWrites=true"
        err = f"Auth failed for {raw_uri} and mongodb://bob:hunter2@db.local:27017/app"
        redacted = mongo_db.redact_mongo_error(err, raw_uri)
        self.assertNotIn("alice", redacted)
        self.assertNotIn("s3cr3tPass!", redacted)
        self.assertNotIn("bob", redacted)
        self.assertNotIn("hunter2", redacted)
        self.assertIn("[REDACTED_MONGODB_URI]", redacted)
        self.assertIn("mongodb://***:***@db.local:27017/app", redacted)

    def test_build_daily_buckets_groups_and_prunes(self) -> None:
        start_dt = date(2026, 12, 1)
        store = {
            "schema_version": 1,
            "date_range": {"start": "2026-12-01", "end": "2026-12-05"},
            "districts": {
                "colombo": {
                    "name": "Colombo",
                    "latitude": 6.9271,
                    "longitude": 79.8612,
                    "records": _make_hourly_records(start_dt, 5),
                },
                "kandy": {
                    "name": "Kandy",
                    "latitude": 7.2906,
                    "longitude": 80.6337,
                    "records": _make_hourly_records(start_dt, 5),
                },
            },
        }
        buckets, cutoff_str = mongo_db._build_daily_buckets(store, max_history_days=3)
        self.assertEqual(cutoff_str, "2026-12-03")
        # 2 districts * 3 retained days (Dec 3, 4, 5)
        self.assertEqual(len(buckets), 6)
        self.assertTrue(all(b["date"] >= "2026-12-03" for b in buckets))
        self.assertTrue(all(len(b["records"]) == 24 for b in buckets))

    async def test_ping_unconfigured_and_redacts_failure(self) -> None:
        db = mongo_db.MongoDatabase()
        unconfigured = dataclasses.replace(config.settings, mongodb_uri=None, mongodb_db="weathercast")
        with patch.object(mongo_db, "settings", unconfigured):
            res = await db.ping()
        self.assertFalse(res["configured"])
        self.assertFalse(res["connected"])
        self.assertEqual(res["database"], "weathercast")

        secret_uri = "mongodb+srv://user:topsecret@cluster.mongodb.net/weathercast"
        configured = dataclasses.replace(config.settings, mongodb_uri=secret_uri, mongodb_db="weathercast")
        db._client = MagicMock()
        db._db = MagicMock()
        db._client.admin.command = AsyncMock(side_effect=RuntimeError(f"Failed connecting to {secret_uri}"))
        with patch.object(mongo_db, "settings", configured):
            err_res = await db.ping()
        self.assertTrue(err_res["configured"])
        self.assertFalse(err_res["connected"])
        self.assertNotIn("topsecret", err_res["error"])
        self.assertNotIn("user:", err_res["error"])

    async def test_connect_and_init_creates_expected_indexes(self) -> None:
        secret_uri = "mongodb+srv://user:pass@cluster.mongodb.net/weathercast"
        configured = dataclasses.replace(config.settings, mongodb_uri=secret_uri, mongodb_db="weathercast")
        collections: dict[str, MagicMock] = {}

        def _get_coll(name: str) -> MagicMock:
            if name not in collections:
                c = MagicMock()
                c.create_index = AsyncMock()
                collections[name] = c
            return collections[name]

        fake_db = MagicMock()
        fake_db.__getitem__.side_effect = _get_coll
        fake_client = MagicMock()
        fake_client.__getitem__.return_value = fake_db
        fake_client.admin.command = AsyncMock(return_value={"ok": 1})

        db = mongo_db.MongoDatabase()
        captured_kwargs: dict[str, object] = {}

        def _fake_motor(uri: str, **kwargs: object) -> MagicMock:
            captured_kwargs.update(kwargs)
            return fake_client

        with (
            patch.object(mongo_db, "settings", configured),
            patch("motor.motor_asyncio.AsyncIOMotorClient", side_effect=_fake_motor),
        ):
            await db.connect_and_init()

        self.assertEqual(captured_kwargs["maxPoolSize"], 10)
        self.assertEqual(captured_kwargs["minPoolSize"], 0)
        self.assertEqual(captured_kwargs["w"], "majority")
        self.assertEqual(captured_kwargs["appName"], "weathercast-api")
        self.assertEqual(
            set(collections.keys()),
            {"forecast_cache", "alerts_cache", "model_runs", "weather_history_daily"},
        )
        collections["forecast_cache"].create_index.assert_any_await("expires_at", expireAfterSeconds=0)
        collections["alerts_cache"].create_index.assert_any_await("expires_at", expireAfterSeconds=0)
        collections["weather_history_daily"].create_index.assert_any_await(
            [("district_slug", 1), ("date", 1)],
            unique=True,
        )

    def test_sync_weather_history_sync_upserts_prunes_and_closes(self) -> None:
        secret_uri = "mongodb+srv://u:p@cluster.mongodb.net/weathercast"
        configured = dataclasses.replace(config.settings, mongodb_uri=secret_uri, mongodb_db="weathercast")
        fake_coll = MagicMock()
        fake_coll.delete_many.return_value = MagicMock(deleted_count=4)
        fake_client = MagicMock()
        fake_client.__getitem__.return_value.__getitem__.return_value = fake_coll

        store = {
            "date_range": {"start": "2026-12-01", "end": "2026-12-03"},
            "districts": {
                "colombo": {
                    "name": "Colombo",
                    "latitude": 6.9271,
                    "longitude": 79.8612,
                    "records": _make_hourly_records(date(2026, 12, 1), 3),
                }
            },
        }
        with (
            patch.object(mongo_db, "settings", configured),
            patch("pymongo.MongoClient", return_value=fake_client),
        ):
            res = mongo_db.sync_weather_history_sync(store, max_history_days=2)

        self.assertTrue(res["synced"])
        self.assertEqual(res["buckets"], 2)
        self.assertEqual(res["pruned"], 4)
        self.assertEqual(res["cutoff_date"], "2026-12-02")
        fake_coll.bulk_write.assert_called_once()
        fake_coll.delete_many.assert_called_once_with({"date": {"$lt": "2026-12-02"}})
        fake_client.close.assert_called_once()

    async def test_services_forecast_and_alerts_fallback_to_mongodb(self) -> None:
        sample_forecast = {"district": {"slug": "colombo"}, "hourly": []}
        sample_alerts = {"alerts": [], "count": 0}
        with (
            patch.object(services.redis_cache, "get_json", AsyncMock(return_value=None)),
            patch.object(services.redis_cache, "set_json", AsyncMock(return_value=True)) as mock_set_redis,
            patch.object(services.neon_db, "get_forecast_cache", AsyncMock(return_value=None)),
            patch.object(services.neon_db, "get_alerts_cache", AsyncMock(return_value=None)),
            patch.object(services.mongo_db, "get_forecast_cache", AsyncMock(return_value=dict(sample_forecast))),
            patch.object(services.mongo_db, "get_alerts_cache", AsyncMock(return_value=dict(sample_alerts))),
        ):
            fc, fc_src = await services.get_forecast_for_district("colombo")
            al, al_src = await services.get_weather_alerts()

        self.assertEqual(fc_src, "mongodb")
        self.assertEqual(fc["cache_source"], "mongodb")
        self.assertEqual(al_src, "mongodb")
        self.assertEqual(al["cache_source"], "mongodb")
        self.assertEqual(mock_set_redis.await_count, 2)

    async def test_health_and_ml_status_expose_mongodb_and_fallback_run(self) -> None:
        transport = httpx.ASGITransport(app=main.app)
        token = create_access_token("admin")
        mongo_ping = {"connected": True, "configured": True, "database": "weathercast", "latency_ms": 12.3, "error": None}
        mongo_run = {"model_name": "XGB-Mongo", "mae": 0.812, "rmse": 1.12}
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            with (
                patch.object(main.redis_cache, "ping", AsyncMock(return_value={"connected": True, "latency_ms": 0.5, "error": None})),
                patch.object(main.neon_db, "ping", AsyncMock(return_value={"configured": False, "connected": False})),
                patch.object(main.neon_db, "get_latest_model_run", AsyncMock(return_value=None)),
                patch.object(main.mongo_db, "ping", AsyncMock(return_value=mongo_ping)),
                patch.object(main.mongo_db, "get_latest_model_run", AsyncMock(return_value=mongo_run)),
            ):
                r_health = await client.get("/health")
                r_status = await client.get("/api/ml/status", headers={"Authorization": f"Bearer {token}"})

        self.assertEqual(r_health.status_code, 200)
        hbody = r_health.json()
        self.assertEqual(hbody["mongodb"], mongo_ping)
        self.assertEqual(hbody["model"]["latest_db_run"], mongo_run)
        self.assertEqual(r_status.status_code, 200)
        self.assertEqual(r_status.json()["mongodb"], mongo_ping)


if __name__ == "__main__":
    unittest.main()
