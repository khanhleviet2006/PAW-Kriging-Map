"""Kiểm thử đơn vị và tích hợp API cho nội suy Ordinary Kriging & xuất dữ liệu."""

from __future__ import annotations

import csv
import io
import json
import struct

import numpy as np
import pytest

from app import kriging_service as ks

FIELD_POLY = [
    [20.322447, 105.995322],
    [20.322758, 105.996089],
    [20.321114, 105.997100],
    [20.320744, 105.996192],
]

SOIL_SAMPLES = [
    {"id": "NODE-01", "lat": 20.32200, "lng": 105.99580, "value": 52.0},
    {"id": "NODE-02", "lat": 20.32210, "lng": 105.99600, "value": 48.0},
    {"id": "NODE-03", "lat": 20.32217, "lng": 105.99622, "value": 55.0},
    {"id": "NODE-04", "lat": 20.32170, "lng": 105.99600, "value": 65.0},
    {"id": "NODE-06", "lat": 20.32189, "lng": 105.99639, "value": 58.0},
    {"id": "NODE-07", "lat": 20.32140, "lng": 105.99620, "value": 60.0},
    {"id": "NODE-08", "lat": 20.32147, "lng": 105.99639, "value": 50.0},
    {"id": "NODE-09", "lat": 20.32150, "lng": 105.99658, "value": 45.0},
]


@pytest.fixture(autouse=True)
def _reset_caches():
    ks.clear_kriging_caches()
    yield
    ks.clear_kriging_caches()


def _parse_png_dimensions(png_bytes: bytes) -> tuple[int, int]:
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n"
    assert png_bytes[12:16] == b"IHDR"
    width, height = struct.unpack(">II", png_bytes[16:24])
    return width, height


def test_loocv_selects_single_best_variogram_model():
    bundle = ks.select_single_best_kriging(SOIL_SAMPLES, [FIELD_POLY])
    assert bundle is not None
    assert bundle["model"] in ks.KRIGING_MODELS
    assert bundle["sample_count"] == len(SOIL_SAMPLES)
    assert set(bundle["rmses"].keys()) == set(ks.KRIGING_MODELS)
    finite_rmses = {m: v for m, v in bundle["rmses"].items() if v is not None}
    assert len(finite_rmses) == 3
    assert bundle["best_rmse"] == min(finite_rmses.values())
    assert bundle["rmses"][bundle["model"]] == bundle["best_rmse"]

    # Điểm nội suy gần trạm có giá trị hợp lý trong dải mẫu
    val, used = ks.calculate_kriging(20.32170, 105.99600, SOIL_SAMPLES, [FIELD_POLY])
    assert val is not None
    assert used is not None and used["model"] == bundle["model"]
    assert 40.0 <= val <= 75.0


def test_kriging_edge_cases_under_three_stations():
    # 0 trạm
    assert ks.select_single_best_kriging([], [FIELD_POLY]) is None
    val0, bundle0 = ks.calculate_kriging(20.3218, 105.9962, [], [FIELD_POLY])
    assert val0 is None and bundle0 is None

    # 1 trạm -> single-station
    one = [SOIL_SAMPLES[0]]
    assert ks.select_single_best_kriging(one, [FIELD_POLY]) is None
    val1, bundle1 = ks.calculate_kriging(20.3218, 105.9962, one, [FIELD_POLY])
    assert val1 == pytest.approx(52.0)
    assert bundle1 is not None and bundle1["model"] == "single-station"
    assert bundle1["best_rmse"] is None

    # 2 trạm -> LOOCV yêu cầu >= 3 nên chọn mặc định spherical, best_rmse = None
    two = [SOIL_SAMPLES[0], SOIL_SAMPLES[3]]
    bundle2 = ks.select_single_best_kriging(two, [FIELD_POLY])
    assert bundle2 is not None
    assert bundle2["model"] == "spherical"
    assert bundle2["best_rmse"] is None
    val2, _ = ks.calculate_kriging(20.32185, 105.99590, two, [FIELD_POLY])
    assert val2 is not None and 50.0 <= val2 <= 67.0


def test_kriging_constant_values_zero_variance():
    constant_samples = [{**s, "value": 55.5} for s in SOIL_SAMPLES[:5]]
    bundle = ks.select_single_best_kriging(constant_samples, [FIELD_POLY])
    assert bundle is not None
    assert bundle["model"] == "constant"
    assert bundle["best_rmse"] == 0.0
    assert bundle["constant_value"] == pytest.approx(55.5)

    val, _ = ks.calculate_kriging(20.3218, 105.9962, constant_samples, [FIELD_POLY])
    assert val == pytest.approx(55.5)


def test_normalize_samples_merges_colocated_and_drops_nonfinite():
    raw = [
        {"id": "A", "lat": 20.322, "lng": 105.996, "value": 50.0},
        {"id": "B", "lat": 20.322, "lng": 105.996, "value": 60.0},
        {"id": "BAD1", "lat": None, "lng": 105.996, "value": 50.0},
        {"id": "BAD2", "lat": 20.321, "lng": 105.996, "value": float("nan")},
    ]
    cleaned = ks.normalize_samples(raw)
    assert len(cleaned) == 1
    assert cleaned[0]["value"] == pytest.approx(55.0)


def test_fallback_numpy_kriging_engine_all_models():
    xs = np.array([0.0, 20.0, 45.0, 15.0, 50.0])
    ys = np.array([0.0, 10.0, 5.0, 35.0, 40.0])
    zs = np.array([48.0, 54.0, 61.0, 52.0, 59.0])
    for model_name in ks.KRIGING_MODELS:
        ok = ks._FallbackOrdinaryKriging(xs, ys, zs, variogram_model=model_name)
        preds, ss = ok.execute("points", np.array([25.0, 0.0]), np.array([20.0, 0.0]))
        assert preds.shape == (2,)
        assert ss.shape == (2,)
        assert np.all(np.isfinite(preds))
        assert abs(preds[1] - 48.0) < 2.0


def test_geometry_helpers_and_raster_generation():
    assert ks.is_point_in_polygon(20.3218, 105.9962, FIELD_POLY) is True
    assert ks.is_point_in_polygon(20.3300, 105.9962, FIELD_POLY) is False
    area = ks.compute_polygon_area_m2(FIELD_POLY)
    assert 10_000 < area < 40_000

    assert ks.resolve_scale("soil_moisture", {"soil_moisture": [35, 75]}) == (35.0, 75.0)
    assert ks.resolve_scale("soil_moisture", None) == (40.0, 70.0)
    r, g, b = ks.get_gis_color(55.0, 40.0, 70.0)
    assert all(0 <= c <= 255 for c in (r, g, b))

    png, bounds, bundle = ks.generate_kriging_raster_png(
        SOIL_SAMPLES, [FIELD_POLY], width=64, height=64
    )
    assert _parse_png_dimensions(png) == (64, 64)
    assert bounds is not None and bounds["north"] > bounds["south"]
    assert bundle is not None and bundle["model"] in ks.KRIGING_MODELS

    # 1 trạm & 0 trạm vẫn xuất PNG hợp lệ
    png1, _, bundle1 = ks.generate_kriging_raster_png(
        [SOIL_SAMPLES[0]], [FIELD_POLY], width=60, height=60
    )
    assert _parse_png_dimensions(png1) == (60, 60)
    assert bundle1 is not None and bundle1["model"] == "single-station"

    png0, _, bundle0 = ks.generate_kriging_raster_png([], [FIELD_POLY], width=60, height=60)
    assert _parse_png_dimensions(png0) == (60, 60)
    assert bundle0 is None


def _setup_multi_node_farm(env):
    """Tạo thêm 3 node với cảm biến đất trong ô A (108.00..108.01, 11.00..11.01)."""
    nodes_spec = [
        ("n1", 11.002, 108.002, 46.0),
        ("n2", 11.008, 108.003, 58.0),
        ("n3", 11.005, 108.008, 66.0),
        ("n4", 11.002, 108.008, 52.0),
    ]
    deployments = {}
    for nid, lat, lng, val in nodes_spec:
        env["post"]("/v1/farms/farm/nodes", {"id": nid, "name": f"Trạm {nid}"})
        env["post"](
            f"/v1/nodes/{nid}/sensors",
            {"id": f"{nid}-soil20", "metric": "soil_moisture", "depth_cm": 20, "calibrated": True},
        )
        stamp = env["current"][0].isoformat()
        ack = env["send"](
            {
                "event_id": f"pos-{nid}",
                "node_id": nid,
                "node_observed_at": stamp,
                "source": "simulation",
                "position": {
                    "latitude": lat,
                    "longitude": lng,
                    "accuracy_m": 2.0,
                    "observed_at": stamp,
                },
                "readings": [],
            }
        )
        dep = env["post"](
            f"/v1/nodes/{nid}/deployments",
            {"position_id": ack["position_id"]},
            env["headers"]["operator"],
        )
        deployments[nid] = (dep, lat, lng, val)

    # Vượt thời gian ổn định 120s để measurement trở thành valid/heat_point
    env["advance"](180)
    stamp = env["current"][0].isoformat()
    for nid, (dep, lat, lng, val) in deployments.items():
        env["send"](
            {
                "event_id": f"val-{nid}",
                "node_id": nid,
                "node_observed_at": stamp,
                "source": "simulation",
                "position": {
                    "latitude": lat,
                    "longitude": lng,
                    "accuracy_m": 2.0,
                    "observed_at": stamp,
                },
                "readings": [
                    {
                        "sensor_id": f"{nid}-soil20",
                        "value": val,
                        "observed_at": stamp,
                        "deployment_id": dep["id"],
                    }
                ],
            }
        )
    return deployments


def test_interpolation_api_meta_raster_value_and_export(env):
    client = env["client"]
    viewer = env["headers"]["viewer"]

    # Chưa có mẫu đo: trả 200 với sample_count = 0
    empty_meta = client.get(
        "/v1/farms/farm/interpolation/meta?metric=soil_moisture&depth_cm=20",
        headers=viewer,
    )
    assert empty_meta.status_code == 200
    assert empty_meta.json()["sample_count"] == 0
    assert empty_meta.json()["model"] is None

    # Yêu cầu xác thực
    assert client.get("/v1/farms/farm/interpolation/meta").status_code == 401

    deployments = _setup_multi_node_farm(env)

    # 1. /interpolation/meta
    meta_res = client.get(
        "/v1/farms/farm/interpolation/meta?metric=soil_moisture&depth_cm=20&vmin=30&vmax=80",
        headers=viewer,
    )
    assert meta_res.status_code == 200
    meta = meta_res.json()
    assert meta["sample_count"] == 4
    assert meta["model"] in ks.KRIGING_MODELS
    assert meta["best_rmse"] is not None
    assert meta["scale_min"] == 30.0
    assert meta["scale_max"] == 80.0
    assert meta["bounds"] is not None

    # 2. /interpolation/raster.png
    raster_res = client.get(
        "/v1/farms/farm/interpolation/raster.png?metric=soil_moisture&depth_cm=20&size=80",
        headers=viewer,
    )
    assert raster_res.status_code == 200
    assert raster_res.headers["content-type"] == "image/png"
    assert _parse_png_dimensions(raster_res.content) == (80, 80)
    assert raster_res.headers["x-kriging-model"] == meta["model"]
    assert raster_res.headers["x-sample-count"] == "4"
    assert float(raster_res.headers["x-bounds-north"]) > float(raster_res.headers["x-bounds-south"])

    # 3. /interpolation/value bên trong ô đất A
    inside_res = client.get(
        "/v1/farms/farm/interpolation/value?lat=11.005&lng=108.005&metric=soil_moisture&depth_cm=20",
        headers=viewer,
    )
    assert inside_res.status_code == 200
    inside = inside_res.json()
    assert inside["in_field"] is True
    assert inside["value"] is not None
    assert inside["std_error"] is not None and inside["std_error"] >= 0
    assert 40.0 <= inside["value"] <= 72.0
    assert inside["point_status"] in ("normal", "warning")
    assert inside["kriging_model"] == meta["model"]
    assert inside["plot"]["id"] == "A"
    assert inside["plot"]["node_count"] == 4
    assert inside["plot"]["min"] == pytest.approx(46.0)
    assert inside["plot"]["max"] == pytest.approx(66.0)
    assert inside["plot"]["avg"] == pytest.approx(55.5)

    # 4. /interpolation/value ngoài ô đất
    outside_res = client.get(
        "/v1/farms/farm/interpolation/value?lat=12.5&lng=109.5&metric=soil_moisture&depth_cm=20",
        headers=viewer,
    )
    assert outside_res.status_code == 200
    outside = outside_res.json()
    assert outside["in_field"] is False
    assert outside["value"] is None
    assert outside["plot"] is None

    # 5. Dữ liệu mới gửi vào phải làm thay đổi kết quả nội suy (không dính cache cũ)
    env["advance"](60)
    stamp = env["current"][0].isoformat()
    for nid, (dep, lat, lng, _) in deployments.items():
        env["send"](
            {
                "event_id": f"const-{nid}",
                "node_id": nid,
                "node_observed_at": stamp,
                "source": "simulation",
                "position": {
                    "latitude": lat,
                    "longitude": lng,
                    "accuracy_m": 2.0,
                    "observed_at": stamp,
                },
                "readings": [
                    {
                        "sensor_id": f"{nid}-soil20",
                        "value": 15.0,
                        "observed_at": stamp,
                        "deployment_id": dep["id"],
                    }
                ],
            }
        )
    updated = client.get(
        "/v1/farms/farm/interpolation/value?lat=11.005&lng=108.005&metric=soil_moisture&depth_cm=20",
        headers=viewer,
    ).json()
    assert updated["kriging_model"] == "constant"
    assert updated["value"] == pytest.approx(15.0)
    assert updated["point_status"] == "warning"

    # 6. Xuất dữ liệu CSV và GeoJSON
    csv_res = client.get(
        "/v1/farms/farm/measurements/export?format=csv&metric=soil_moisture",
        headers=viewer,
    )
    assert csv_res.status_code == 200
    assert "text/csv" in csv_res.headers["content-type"]
    assert "farm-measurements.csv" in csv_res.headers["content-disposition"]
    rows = list(csv.DictReader(io.StringIO(csv_res.content.decode("utf-8-sig"))))
    assert len(rows) == 8
    assert rows[0]["metric"] == "soil_moisture"
    assert float(rows[0]["latitude"]) > 0

    gj_res = client.get(
        "/v1/farms/farm/measurements/export?format=geojson&metric=soil_moisture",
        headers=viewer,
    )
    assert gj_res.status_code == 200
    gj = json.loads(gj_res.content.decode("utf-8"))
    assert gj["type"] == "FeatureCollection"
    assert gj["count"] == 8
    assert gj["features"][0]["geometry"]["type"] == "Point"


def test_doiche_simulator_value_scenarios():
    import random

    from scripts.simulate_doiche import compute_reading_value

    rng = random.Random(42)
    normal = compute_reading_value("NODE-01", "soil_moisture", 0, 0, rng, "NORMAL", "NODE-09")
    assert 40.0 <= normal <= 70.0

    low = compute_reading_value("NODE-09", "soil_moisture", 1, 8, rng, "LOW_SOIL_MOISTURE", "NODE-09")
    assert low < 35.0

    hot = compute_reading_value("NODE-05", "air_temperature", 1, 4, rng, "HIGH_AIR_TEMPERATURE", "NODE-09")
    assert hot > 33.0

    drought = compute_reading_value("NODE-09", "soil_moisture", 10, 8, rng, "DROUGHT_GRADIENT", "NODE-09")
    assert drought < 35.0


def test_variance_raster_time_travel_demo_and_backup(env, tmp_path):
    from scripts.backup_db import backup_sqlite

    client = env["client"]
    viewer = env["headers"]["viewer"]
    deployments = _setup_multi_node_farm(env)

    # 1. Variance raster PNG
    var_res = client.get(
        "/v1/farms/farm/interpolation/raster.png?metric=soil_moisture&depth_cm=20&size=64&mode=variance",
        headers=viewer,
    )
    assert var_res.status_code == 200
    assert _parse_png_dimensions(var_res.content) == (64, 64)

    # 2. Time-travel `at` query parameter (trước khi có số đo -> sample_count = 0; sau khi có -> 4)
    past_iso = "2026-11-14T07:59:00+00:00"
    past_meta = client.get(
        "/v1/farms/farm/interpolation/meta",
        params={"metric": "soil_moisture", "depth_cm": 20, "at": past_iso},
        headers=viewer,
    )
    assert past_meta.status_code == 200
    assert past_meta.json()["sample_count"] == 0

    after_first_iso = env["current"][0].isoformat()
    # Gửi bộ giá trị mới sau đó để kiểm tra time-travel vẫn lấy đúng giá trị cũ tại after_first_iso
    env["advance"](120)
    later_stamp = env["current"][0].isoformat()
    for nid, (dep, lat, lng, _) in deployments.items():
        env["send"](
            {
                "event_id": f"later-{nid}",
                "node_id": nid,
                "node_observed_at": later_stamp,
                "source": "simulation",
                "position": {"latitude": lat, "longitude": lng, "accuracy_m": 2.0, "observed_at": later_stamp},
                "readings": [
                    {
                        "sensor_id": f"{nid}-soil20",
                        "value": 20.0,
                        "observed_at": later_stamp,
                        "deployment_id": dep["id"],
                    }
                ],
            }
        )

    old_val = client.get(
        "/v1/farms/farm/interpolation/value",
        params={"lat": 11.005, "lng": 108.005, "metric": "soil_moisture", "depth_cm": 20, "at": after_first_iso},
        headers=viewer,
    ).json()
    assert old_val["value"] > 40.0

    # 3. Demo scenario endpoint (mặc định tắt -> 403; bật -> 200)
    assert client.post("/v1/farms/farm/demo/scenario?scenario=DROUGHT_GRADIENT", headers=viewer).status_code == 403
    env["app"].state.settings.demo_controls_enabled = True
    demo_res = client.post("/v1/farms/farm/demo/scenario?scenario=DROUGHT_GRADIENT", headers=viewer)
    assert demo_res.status_code == 200
    assert demo_res.json()["scenario"] == "DROUGHT_GRADIENT"

    # 4. SQLite online backup
    db_file = tmp_path / "test.db"
    if db_file.is_file():
        bkp = backup_sqlite(db_file, tmp_path / "backups", keep=2)
        assert bkp.is_file() and bkp.stat().st_size > 0


