# ============================================================================
# DỊCH VỤ NỘI SUY ORDINARY KRIGING (TÍCH HỢP TỪ APP 2 VÀO BACKEND PAW)
# Chức năng chính:
#   - Đánh giá 3 mô hình variogram ('spherical', 'exponential', 'gaussian') bằng LOOCV
#   - Chọn 1 mô hình duy nhất có RMSE nhỏ nhất và cache lại theo bộ dữ liệu hiện tại
#   - Nội suy cho 1 điểm bất kỳ hoặc toàn bộ lưới pixel bên trong các đa giác ô đất
#   - Xuất ảnh PNG raster RGBA chuẩn GIS để phủ lên bản đồ vệ tinh offline
#   - Tính toán thống kê tổng hợp cho từng ô đất (trung bình, min, max, diện tích, trạng thái)
# ============================================================================

from __future__ import annotations

import math
import struct
import zlib
from typing import Any

import numpy as np
from shapely import contains_xy as _shapely_contains_xy
from shapely.geometry import Polygon as _ShapelyPolygon

try:
    from pykrige.ok import OrdinaryKriging as _PyKrigeOK

    HAS_PYKRIGE = True
except ImportError:  # pragma: no cover
    _PyKrigeOK = None
    HAS_PYKRIGE = False

KRIGING_MODELS = ("spherical", "exponential", "gaussian")
METERS_PER_DEG_LAT = 110750.0

DEFAULT_SCALES: dict[str, tuple[float, float]] = {
    "soil_moisture": (40.0, 70.0),
    "air_temperature": (18.0, 36.0),
    "air_humidity": (45.0, 95.0),
    "soil_ph": (5.0, 8.0),
}

RASTER_ALPHA = 175
_SELECTED_MODEL_CACHE: dict[tuple, dict[str, Any]] = {}
# Cache mặt nạ pixel bên trong đa giác theo (polys_sig, width, height)
_POLYGON_MASK_CACHE: dict[tuple, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
# Cache ảnh PNG raster Kriging trong RAM theo (dataset_sig, width, height, vmin, vmax, alpha)
_RASTER_PNG_CACHE: dict[tuple, tuple[bytes, dict[str, float] | None, dict[str, Any] | None]] = {}


def _meters_per_deg_lng(lat: float) -> float:
    return 111320.0 * math.cos(math.radians(lat))


def _to_xy_meters(lats, lngs, ref_lat: float, ref_lng: float):
    x = (np.asarray(lngs, dtype=np.float64) - ref_lng) * _meters_per_deg_lng(ref_lat)
    y = (np.asarray(lats, dtype=np.float64) - ref_lat) * METERS_PER_DEG_LAT
    return x, y


def geojson_polygon_to_latlng_ring(geometry: dict[str, Any]) -> list[list[float]]:
    coords = geometry.get("coordinates") if isinstance(geometry, dict) else None
    if not coords or not coords[0]:
        return []
    ring = [[float(pt[1]), float(pt[0])] for pt in coords[0] if len(pt) >= 2]
    if len(ring) >= 2 and ring[0] == ring[-1]:
        ring = ring[:-1]
    return ring


def compute_polygon_area_m2(polygon: list[list[float]]) -> float:
    if not polygon or len(polygon) < 3:
        return 0.0
    ref_lat = sum(c[0] for c in polygon) / len(polygon)
    ref_lng = sum(c[1] for c in polygon) / len(polygon)
    xs, ys = _to_xy_meters(
        [c[0] for c in polygon],
        [c[1] for c in polygon],
        ref_lat,
        ref_lng,
    )
    return 0.5 * abs(float(np.dot(xs, np.roll(ys, -1)) - np.dot(ys, np.roll(xs, -1))))


def get_polygons_bounds(polygons: list[list[list[float]]]) -> dict[str, float] | None:
    lats = [c[0] for poly in polygons for c in poly]
    lngs = [c[1] for poly in polygons for c in poly]
    if not lats or not lngs:
        return None
    return {
        "south": min(lats),
        "north": max(lats),
        "west": min(lngs),
        "east": max(lngs),
    }


def is_point_in_polygon(lat: float, lng: float, polygon: list[list[float]]) -> bool:
    if not polygon or len(polygon) < 3:
        return False
    inside = False
    n = len(polygon)
    j = n - 1
    for i in range(n):
        yi, xi = polygon[i][0], polygon[i][1]
        yj, xj = polygon[j][0], polygon[j][1]
        if ((yi > lat) != (yj > lat)) and (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi):
            inside = not inside
        j = i
    return inside


def _variogram_gamma(h: np.ndarray, model_name: str, sill: float, rng: float, nugget: float):
    h = np.asarray(h, dtype=np.float64)
    out = np.zeros_like(h, dtype=np.float64)
    pos = h > 0
    r = max(float(rng), 1e-6)
    psill = max(float(sill) - float(nugget), 1e-6)

    if model_name == "spherical":
        hr = np.minimum(h[pos] / r, 1.0)
        out[pos] = nugget + psill * (1.5 * hr - 0.5 * (hr**3))
    elif model_name == "exponential":
        out[pos] = nugget + psill * (1.0 - np.exp(-3.0 * h[pos] / r))
    else:
        out[pos] = nugget + psill * (1.0 - np.exp(-3.0 * ((h[pos] / r) ** 2)))
    return out


class _FallbackOrdinaryKriging:
    """Bộ giải Ordinary Kriging thuần NumPy dùng khi môi trường chưa cài pykrige."""

    def __init__(self, x: np.ndarray, y: np.ndarray, z: np.ndarray, variogram_model: str):
        self.x = np.asarray(x, dtype=np.float64)
        self.y = np.asarray(y, dtype=np.float64)
        self.z = np.asarray(z, dtype=np.float64)
        self.model_name = variogram_model

        dx = self.x[:, None] - self.x[None, :]
        dy = self.y[:, None] - self.y[None, :]
        dist = np.hypot(dx, dy)
        max_dist = float(np.max(dist)) if dist.size else 1.0
        var_z = float(np.var(self.z)) if len(self.z) > 1 else 1.0
        self.sill = max(var_z, 1e-4)
        self.nugget = 0.05 * self.sill
        self.range_ = max(max_dist * 0.65, 1.0)

        n = len(self.z)
        gamma = _variogram_gamma(dist, variogram_model, self.sill, self.range_, self.nugget)
        mat = np.ones((n + 1, n + 1), dtype=np.float64)
        mat[:n, :n] = gamma
        mat[n, n] = 0.0
        np.fill_diagonal(mat[:n, :n], 0.0)
        mat[:n, :n] += np.eye(n) * 1e-9
        self._inv = np.linalg.pinv(mat)

    def execute(self, style: str, qx: np.ndarray, qy: np.ndarray):
        qx = np.asarray(qx, dtype=np.float64)
        qy = np.asarray(qy, dtype=np.float64)
        dx = self.x[:, None] - qx[None, :]
        dy = self.y[:, None] - qy[None, :]
        dist = np.hypot(dx, dy)
        gamma = _variogram_gamma(dist, self.model_name, self.sill, self.range_, self.nugget)
        rhs = np.vstack([gamma, np.ones((1, len(qx)), dtype=np.float64)])
        weights = self._inv @ rhs
        preds = weights[: len(self.z), :].T @ self.z
        ss = np.sum(weights * rhs, axis=0)
        return preds, ss


def _fit_ok(x: np.ndarray, y: np.ndarray, z: np.ndarray, model_name: str):
    if HAS_PYKRIGE and _PyKrigeOK is not None:
        return _PyKrigeOK(
            x,
            y,
            z,
            variogram_model=model_name,
            verbose=False,
            enable_plotting=False,
        )
    return _FallbackOrdinaryKriging(x, y, z, variogram_model=model_name)


def _loocv_rmse(x: np.ndarray, y: np.ndarray, z: np.ndarray, model_name: str) -> float:
    n = len(z)
    if n < 3:
        return float("inf")
    sq_errors: list[float] = []
    for i in range(n):
        mask = np.ones(n, dtype=bool)
        mask[i] = False
        try:
            ok_cv = _fit_ok(x[mask], y[mask], z[mask], model_name)
            pred, _ = ok_cv.execute("points", np.array([x[i]]), np.array([y[i]]))
            val = float(np.asarray(pred)[0])
            if not math.isfinite(val):
                return float("inf")
            sq_errors.append((val - float(z[i])) ** 2)
        except Exception:
            return float("inf")
    return math.sqrt(sum(sq_errors) / len(sq_errors)) if sq_errors else float("inf")


def _dataset_signature(samples: list[dict[str, Any]], polygons: list[list[list[float]]]) -> tuple:
    samples_sig = tuple(
        sorted(
            (
                str(s.get("id", "")),
                round(float(s["lat"]), 9),
                round(float(s["lng"]), 9),
                round(float(s["value"]), 6),
            )
            for s in samples
        )
    )
    polys_sig = tuple(
        tuple((round(float(c[0]), 9), round(float(c[1]), 9)) for c in poly) for poly in polygons
    )
    return (samples_sig, polys_sig)


def normalize_samples(samples: list[dict[str, Any]]) -> list[dict[str, Any]]:
    grouped: dict[tuple[float, float], list[dict[str, Any]]] = {}
    for item in samples:
        lat = item.get("lat")
        lng = item.get("lng")
        val = item.get("value")
        if lat is None or lng is None or val is None:
            continue
        f_lat, f_lng, f_val = float(lat), float(lng), float(val)
        if not (math.isfinite(f_lat) and math.isfinite(f_lng) and math.isfinite(f_val)):
            continue
        key = (round(f_lat, 7), round(f_lng, 7))
        grouped.setdefault(key, []).append(
            {"id": item.get("id", f"{key[0]},{key[1]}"), "lat": f_lat, "lng": f_lng, "value": f_val}
        )

    return [
        {
            "id": entries[0]["id"],
            "lat": sum(e["lat"] for e in entries) / len(entries),
            "lng": sum(e["lng"] for e in entries) / len(entries),
            "value": sum(e["value"] for e in entries) / len(entries),
        }
        for entries in grouped.values()
    ]


def select_single_best_kriging(
    samples: list[dict[str, Any]],
    polygons: list[list[list[float]]],
) -> dict[str, Any] | None:
    valid_samples = normalize_samples(samples)
    if len(valid_samples) < 2:
        return None

    key = _dataset_signature(valid_samples, polygons)
    if key in _SELECTED_MODEL_CACHE:
        return _SELECTED_MODEL_CACHE[key]

    bounds = get_polygons_bounds(polygons)
    if bounds is not None:
        ref_lat = 0.5 * (bounds["south"] + bounds["north"])
        ref_lng = 0.5 * (bounds["west"] + bounds["east"])
    else:
        ref_lat = sum(s["lat"] for s in valid_samples) / len(valid_samples)
        ref_lng = sum(s["lng"] for s in valid_samples) / len(valid_samples)

    lats = [s["lat"] for s in valid_samples]
    lngs = [s["lng"] for s in valid_samples]
    z = np.asarray([s["value"] for s in valid_samples], dtype=np.float64)
    x, y = _to_xy_meters(lats, lngs, ref_lat, ref_lng)

    if float(np.ptp(z)) < 1e-9:
        bundle = {
            "model": "constant",
            "ok": None,
            "constant_value": float(z[0]),
            "ref_lat": ref_lat,
            "ref_lng": ref_lng,
            "rmses": {m: 0.0 for m in KRIGING_MODELS},
            "best_rmse": 0.0,
            "sample_count": len(valid_samples),
            "engine": "pykrige" if HAS_PYKRIGE else "numpy-fallback",
        }
        _SELECTED_MODEL_CACHE[key] = bundle
        return bundle

    rmses = {m: _loocv_rmse(x, y, z, m) for m in KRIGING_MODELS}
    best_model = min(KRIGING_MODELS, key=lambda m: rmses[m])
    if not math.isfinite(rmses[best_model]):
        best_model = "spherical"

    best_ok = _fit_ok(x, y, z, best_model)
    best_rmse = rmses[best_model] if math.isfinite(rmses[best_model]) else None

    bundle = {
        "model": best_model,
        "ok": best_ok,
        "constant_value": None,
        "ref_lat": ref_lat,
        "ref_lng": ref_lng,
        "rmses": {m: (round(v, 4) if math.isfinite(v) else None) for m, v in rmses.items()},
        "best_rmse": round(best_rmse, 4) if best_rmse is not None else None,
        "sample_count": len(valid_samples),
        "engine": "pykrige" if HAS_PYKRIGE else "numpy-fallback",
    }
    if len(_SELECTED_MODEL_CACHE) > 24:
        _SELECTED_MODEL_CACHE.clear()
    _SELECTED_MODEL_CACHE[key] = bundle
    return bundle


def calculate_kriging_with_error(
    lat: float,
    lng: float,
    samples: list[dict[str, Any]],
    polygons: list[list[list[float]]],
) -> tuple[float | None, float | None, dict[str, Any] | None]:
    valid_samples = normalize_samples(samples)
    if not valid_samples:
        return None, None, None
    if len(valid_samples) == 1:
        return (
            float(valid_samples[0]["value"]),
            None,
            {
                "model": "single-station",
                "best_rmse": None,
                "rmses": {},
                "sample_count": 1,
                "engine": "pykrige" if HAS_PYKRIGE else "numpy-fallback",
            },
        )

    bundle = select_single_best_kriging(valid_samples, polygons)
    if bundle is None:
        return None, None, None
    if bundle["constant_value"] is not None:
        return float(bundle["constant_value"]), 0.0, bundle

    qx, qy = _to_xy_meters([lat], [lng], bundle["ref_lat"], bundle["ref_lng"])
    pred, ss = bundle["ok"].execute("points", qx, qy)
    val = float(np.asarray(pred)[0])
    var_val = float(np.asarray(ss)[0]) if ss is not None else float("nan")
    std_err = math.sqrt(max(0.0, var_val)) if math.isfinite(var_val) else None
    if math.isfinite(val):
        return val, std_err, bundle
    return float(np.mean([s["value"] for s in valid_samples])), None, bundle


def calculate_kriging(
    lat: float,
    lng: float,
    samples: list[dict[str, Any]],
    polygons: list[list[list[float]]],
) -> tuple[float | None, dict[str, Any] | None]:
    val, _, bundle = calculate_kriging_with_error(lat, lng, samples, polygons)
    return val, bundle


def clear_kriging_caches() -> None:
    _SELECTED_MODEL_CACHE.clear()
    _POLYGON_MASK_CACHE.clear()
    _RASTER_PNG_CACHE.clear()


def resolve_scale(metric: str, thresholds: dict[str, list[float]] | None = None) -> tuple[float, float]:
    if thresholds and metric in thresholds and len(thresholds[metric]) == 2:
        low, high = float(thresholds[metric][0]), float(thresholds[metric][1])
        if high > low:
            return low, high
    return DEFAULT_SCALES.get(metric, (0.0, 100.0))


def get_gis_color(value: float, vmin: float = 40.0, vmax: float = 70.0) -> tuple[int, int, int]:
    span = max(vmax - vmin, 1e-6)
    val = max(vmin, min(vmax, value))
    ratio = (val - vmin) / span

    if ratio < 0.15:
        t = ratio / 0.15
        r, g, b = 239, round(68 * t), round(68 * t)
    elif ratio < 0.3:
        t = (ratio - 0.15) / 0.15
        r, g, b = 239, round(68 + 60 * t), 68
    elif ratio < 0.45:
        t = (ratio - 0.3) / 0.15
        r, g, b = round(239 - 5 * t), round(128 + 51 * t), round(68 - 60 * t)
    elif ratio < 0.6:
        t = (ratio - 0.45) / 0.15
        r, g, b = round(234 - 200 * t), round(179 + 18 * t), round(8 + 86 * t)
    elif ratio < 0.75:
        t = (ratio - 0.6) / 0.15
        r, g, b = round(34 - 20 * t), round(197 - 32 * t), round(94 + 139 * t)
    else:
        t = (ratio - 0.75) / 0.25
        r, g, b = round(14 - 14 * t), round(165 - 165 * t), round(233 + 22 * t)

    return int(r), int(g), int(b)


def _encode_rgba_png(width: int, height: int, rgba_bytes: bytearray) -> bytes:
    def png_chunk(chunk_type: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)

    raw_rows = bytearray()
    stride = width * 4
    for y in range(height):
        raw_rows.append(0)
        start = y * stride
        raw_rows.extend(rgba_bytes[start : start + stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=6)

    return (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", idat)
        + png_chunk(b"IEND", b"")
    )


def _get_polygon_pixel_mask(
    polygons: list[list[list[float]]],
    bounds: dict[str, float],
    width: int,
    height: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    polys_sig = tuple(
        tuple((round(float(c[0]), 9), round(float(c[1]), 9)) for c in poly) for poly in polygons
    )
    mask_key = (polys_sig, int(width), int(height))
    cached = _POLYGON_MASK_CACHE.get(mask_key)
    if cached is not None:
        return cached

    lat_axis = np.linspace(bounds["north"], bounds["south"], height, endpoint=False)
    lng_axis = np.linspace(bounds["west"], bounds["east"], width, endpoint=False)
    grid_lng, grid_lat = np.meshgrid(lng_axis, lat_axis)

    mask = np.zeros((height, width), dtype=bool)
    for poly in polygons:
        if len(poly) < 3:
            continue
        geom = _ShapelyPolygon([(float(c[1]), float(c[0])) for c in poly])
        if not geom.is_empty:
            mask |= _shapely_contains_xy(geom, grid_lng, grid_lat)

    ys, xs = np.nonzero(mask)
    in_lats = lat_axis[ys]
    in_lngs = lng_axis[xs]
    entry = (ys, xs, in_lats, in_lngs)
    if len(_POLYGON_MASK_CACHE) >= 24:
        _POLYGON_MASK_CACHE.pop(next(iter(_POLYGON_MASK_CACHE)))
    _POLYGON_MASK_CACHE[mask_key] = entry
    return entry


def get_uncertainty_color(std_err: float, max_err: float) -> tuple[int, int, int, int]:
    span = max(max_err, 1e-6)
    ratio = max(0.0, min(1.0, std_err / span))
    if ratio < 0.35:
        return 254, 243, 199, round(ratio / 0.35 * 70)
    if ratio < 0.7:
        t = (ratio - 0.35) / 0.35
        return 249, round(158 - 43 * t), round(11 + 11 * t), round(90 + 80 * t)
    t = (ratio - 0.7) / 0.3
    return 220, round(38 * (1 - t)), round(38 * (1 - t)), round(170 + 50 * t)


def generate_kriging_raster_png(
    samples: list[dict[str, Any]],
    polygons: list[list[list[float]]],
    width: int = 240,
    height: int = 240,
    vmin: float = 40.0,
    vmax: float = 70.0,
    alpha: int = RASTER_ALPHA,
    mode: str = "value",
) -> tuple[bytes, dict[str, float] | None, dict[str, Any] | None]:
    bounds = get_polygons_bounds(polygons)
    if bounds is None:
        return _encode_rgba_png(width, height, bytearray(width * height * 4)), None, None

    valid_samples = normalize_samples(samples)
    raster_key = (
        _dataset_signature(valid_samples, polygons),
        int(width),
        int(height),
        round(float(vmin), 4),
        round(float(vmax), 4),
        int(alpha),
        mode,
    )
    cached_raster = _RASTER_PNG_CACHE.get(raster_key)
    if cached_raster is not None:
        return cached_raster

    rgba = bytearray(width * height * 4)
    ys, xs, in_lats, in_lngs = _get_polygon_pixel_mask(polygons, bounds, width, height)
    inside_count = int(len(ys))

    bundle: dict[str, Any] | None = None
    alpha_clamped = max(0, min(255, int(alpha)))

    if inside_count > 0 and len(valid_samples) >= 2:
        bundle = select_single_best_kriging(valid_samples, polygons)
        if bundle is not None:
            mean_val = float(np.mean([s["value"] for s in valid_samples]))
            if bundle["constant_value"] is not None:
                preds = np.full(inside_count, float(bundle["constant_value"]), dtype=np.float64)
                std_errs = np.zeros(inside_count, dtype=np.float64)
            else:
                qx, qy = _to_xy_meters(in_lats, in_lngs, bundle["ref_lat"], bundle["ref_lng"])
                raw_pred, raw_ss = bundle["ok"].execute("points", qx, qy)
                preds = np.asarray(raw_pred, dtype=np.float64)
                ss_arr = np.asarray(raw_ss, dtype=np.float64) if raw_ss is not None else np.zeros(inside_count)
                std_errs = np.sqrt(np.maximum(0.0, np.nan_to_num(ss_arr, nan=0.0)))

            if mode == "variance":
                max_err = max(float(np.max(std_errs)) if std_errs.size else 0.0, 0.25 * max(vmax - vmin, 1.0) * 0.25)
                for idx in range(inside_count):
                    r, g, b, a_val = get_uncertainty_color(float(std_errs[idx]), max_err)
                    scaled_a = round(a_val * (alpha_clamped / 255.0))
                    p = (int(ys[idx]) * width + int(xs[idx])) * 4
                    rgba[p] = r
                    rgba[p + 1] = g
                    rgba[p + 2] = b
                    rgba[p + 3] = scaled_a
            else:
                for idx in range(inside_count):
                    val = float(preds[idx])
                    clean_val = val if math.isfinite(val) else mean_val
                    r, g, b = get_gis_color(clean_val, vmin=vmin, vmax=vmax)
                    p = (int(ys[idx]) * width + int(xs[idx])) * 4
                    rgba[p] = r
                    rgba[p + 1] = g
                    rgba[p + 2] = b
                    rgba[p + 3] = alpha_clamped
    elif inside_count > 0 and len(valid_samples) == 1:
        if mode == "variance":
            for idx in range(inside_count):
                p = (int(ys[idx]) * width + int(xs[idx])) * 4
                rgba[p] = 220
                rgba[p + 1] = 38
                rgba[p + 2] = 38
                rgba[p + 3] = round(140 * (alpha_clamped / 255.0))
        else:
            val = float(valid_samples[0]["value"])
            r, g, b = get_gis_color(val, vmin=vmin, vmax=vmax)
            for idx in range(inside_count):
                p = (int(ys[idx]) * width + int(xs[idx])) * 4
                rgba[p] = r
                rgba[p + 1] = g
                rgba[p + 2] = b
                rgba[p + 3] = alpha_clamped
        bundle = {
            "model": "single-station",
            "best_rmse": None,
            "rmses": {},
            "sample_count": 1,
            "engine": "pykrige" if HAS_PYKRIGE else "numpy-fallback",
        }

    result = (_encode_rgba_png(width, height, rgba), bounds, bundle)
    if len(_RASTER_PNG_CACHE) >= 32:
        _RASTER_PNG_CACHE.pop(next(iter(_RASTER_PNG_CACHE)))
    _RASTER_PNG_CACHE[raster_key] = result
    return result


def compute_plot_summary(
    plot: dict[str, Any],
    snapshot_data: dict[str, Any],
    metric: str,
    depth_cm: float | None = None,
) -> dict[str, Any]:
    ring = geojson_polygon_to_latlng_ring(plot["geometry"])
    area_m2 = compute_polygon_area_m2(ring)
    plot_id = plot["id"]

    plot_nodes = []
    for node in snapshot_data.get("nodes", []):
        pos = node.get("position")
        dep = node.get("deployment")
        in_plot = (dep and dep.get("plot_id") == plot_id) or (
            pos and is_point_in_polygon(float(pos["latitude"]), float(pos["longitude"]), ring)
        )
        if in_plot:
            plot_nodes.append(node)

    node_ids = {n["id"] for n in plot_nodes}
    latest_by_node: dict[str, list[dict[str, Any]]] = {}
    for reading in snapshot_data.get("latest", []):
        if reading["node_id"] in node_ids or reading.get("plot_id") == plot_id:
            latest_by_node.setdefault(reading["node_id"], []).append(reading)

    metric_values: list[float] = []
    warning_count = 0
    offline_count = sum(1 for n in plot_nodes if n.get("connectivity") == "offline")
    nodes_summary = []

    for node in plot_nodes:
        readings = latest_by_node.get(node["id"], [])
        matching = [
            r
            for r in readings
            if r["metric"] == metric
            and (not metric.startswith("soil_") or depth_cm is None or r.get("depth_cm") == depth_cm)
        ]
        selected_reading = matching[0] if matching else None
        if selected_reading and selected_reading.get("quality") == "valid":
            metric_values.append(float(selected_reading["value"]))
        if any(r.get("status") == "warning" for r in readings):
            warning_count += 1

        node_metrics = {
            r["metric"]: {
                "value": r["value"],
                "unit": r["unit"],
                "status": r.get("status"),
                "depth_cm": r.get("depth_cm"),
                "observed_at": r.get("observed_at"),
            }
            for r in readings
        }
        has_soil = any(r["metric"].startswith("soil_") for r in readings)
        has_air = any(r["metric"].startswith("air_") for r in readings)
        nodes_summary.append(
            {
                "id": node["id"],
                "name": node["name"],
                "connectivity": node.get("connectivity"),
                "node_kind": "air" if (has_air and not has_soil) else "soil",
                "position": node.get("position"),
                "selected_value": selected_reading["value"] if selected_reading else None,
                "selected_unit": selected_reading["unit"] if selected_reading else None,
                "selected_status": selected_reading.get("status") if selected_reading else None,
                "metrics": node_metrics,
            }
        )

    plot_alerts = [
        a for a in snapshot_data.get("alerts", []) if a.get("plot_id") == plot_id or a.get("node_id") in node_ids
    ]

    if not plot_nodes or not metric_values:
        status = "offline" if offline_count and offline_count == len(plot_nodes) else "no-data"
    elif warning_count > 0:
        status = "warning"
    elif offline_count > 0:
        status = "stale"
    else:
        status = "normal"

    return {
        "id": plot_id,
        "name": plot["name"],
        "area_m2": round(area_m2, 1),
        "area_ha": round(area_m2 / 10000.0, 4),
        "bounds": get_polygons_bounds([ring]),
        "node_count": len(plot_nodes),
        "valid_count": len(metric_values),
        "avg": round(sum(metric_values) / len(metric_values), 1) if metric_values else None,
        "min": round(min(metric_values), 1) if metric_values else None,
        "max": round(max(metric_values), 1) if metric_values else None,
        "status": status,
        "warning_count": warning_count,
        "alert_count": len(plot_alerts),
        "nodes": nodes_summary,
    }
