"""Local raster MBTiles serving with pooled read-only SQLite connections and metadata caching."""

import html
import json
import re
import sqlite3
import threading
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from .auth import Principal, authenticate

router = APIRouter(prefix="/v1/farms/{farm_id}/imagery", tags=["Offline imagery"])
IDENTIFIER = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$")

MIME_BY_FORMAT = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
}

# Cache metadata theo (path, mtime_ns, size) để không mở lại SQLite trên mỗi tile request
_METADATA_CACHE: dict[tuple[str, int, int], dict] = {}
_METADATA_LOCK = threading.Lock()

# Pool kết nối SQLite read-only theo (thread_id, path) để tránh rò rỉ file descriptor trên Windows
_CONN_LOCK = threading.Lock()
_CONN_POOL: dict[tuple[int, str], sqlite3.Connection] = {}


def _get_ro_connection(path: Path) -> sqlite3.Connection:
    """Lấy hoặc khởi tạo kết nối SQLite read-only dùng chung cho thread hiện tại."""
    key = (threading.get_ident(), str(path))
    with _CONN_LOCK:
        conn = _CONN_POOL.get(key)
        if conn is not None:
            return conn
    conn = sqlite3.connect(
        f"{path.as_uri()}?mode=ro",
        uri=True,
        check_same_thread=False,
        timeout=10,
    )
    conn.execute("PRAGMA query_only=ON")
    with _CONN_LOCK:
        # Giới hạn kích thước pool an toàn để không tích tụ FD nếu threadpool mở rộng
        if len(_CONN_POOL) >= 64:
            old_key, old_conn = next(iter(_CONN_POOL.items()))
            _CONN_POOL.pop(old_key, None)
            try:
                old_conn.close()
            except sqlite3.Error:
                pass
        _CONN_POOL[key] = conn
    return conn


def close_all_imagery_connections() -> None:
    """Đóng toàn bộ kết nối SQLite MBTiles đang mở (được gọi khi FastAPI lifespan shutdown)."""
    with _CONN_LOCK:
        conns = list(_CONN_POOL.values())
        _CONN_POOL.clear()
    for conn in conns:
        try:
            conn.close()
        except sqlite3.Error:
            pass
    with _METADATA_LOCK:
        _METADATA_CACHE.clear()


def dataset(root: Path, identifier: str) -> Path:
    if not IDENTIFIER.fullmatch(identifier):
        raise HTTPException(404, "Không tìm thấy bộ ảnh")
    path = (root / f"{identifier}.mbtiles").resolve()
    if not path.is_relative_to(root.resolve()) or not path.is_file():
        raise HTTPException(404, "Chưa cài bộ ảnh offline")
    return path


def _parse_standard_mbtiles(record: dict[str, str], path: Path, fallback_farm_id: str | None) -> dict:
    bounds_raw = record.get("bounds", "")
    try:
        bounds = [float(v.strip()) for v in bounds_raw.split(",")]
        if len(bounds) != 4:
            raise ValueError
    except ValueError:
        bounds = [105.99, 20.3171, 105.998, 20.3232]

    try:
        minzoom = int(record.get("minzoom", "14"))
    except ValueError:
        minzoom = 14
    try:
        maxzoom = int(record.get("maxzoom", "19"))
    except ValueError:
        maxzoom = 19

    fmt = (record.get("format") or "png").strip().lower()
    if fmt not in MIME_BY_FORMAT:
        fmt = "png"

    name = record.get("name") or path.stem
    return {
        "farm_id": fallback_farm_id or "*",
        "attribution": f"Offline MBTiles · {name}",
        "license": "Local Offline MBTiles",
        "license_url": "",
        "offline_rights_confirmed": True,
        "bounds": bounds,
        "minzoom": minzoom,
        "maxzoom": maxzoom,
        "format": fmt,
    }


def metadata(path: Path, fallback_farm_id: str | None = None) -> dict:
    try:
        stat = path.stat()
        cache_key = (str(path), stat.st_mtime_ns, stat.st_size)
    except OSError:
        raise HTTPException(404, "Chưa cài bộ ảnh offline") from None

    with _METADATA_LOCK:
        cached = _METADATA_CACHE.get(cache_key)
    if cached is not None:
        return dict(cached)

    try:
        conn = _get_ro_connection(path)
        record = dict(conn.execute("SELECT name,value FROM metadata"))
        if "paw" in record:
            result = json.loads(record["paw"])
            if not result.get("offline_rights_confirmed"):
                raise ValueError("Missing license acknowledgement")
            fmt = (record.get("format") or result.get("format") or "png").strip().lower()
            result["format"] = fmt if fmt in MIME_BY_FORMAT else "png"
        elif "format" in record or "minzoom" in record or "bounds" in record:
            result = _parse_standard_mbtiles(record, path, fallback_farm_id)
        else:
            raise ValueError("Missing MBTiles metadata")
    except (sqlite3.Error, ValueError, KeyError):
        raise HTTPException(422, "Bộ ảnh hoặc thông tin giấy phép không hợp lệ") from None

    with _METADATA_LOCK:
        _METADATA_CACHE[cache_key] = dict(result)
    return result


def _matches_farm(record: dict, farm_id: str) -> bool:
    return record.get("farm_id") in (farm_id, "*")


@router.get("")
def catalog(farm_id: str, request: Request, actor: Principal = Depends(authenticate)):
    actor.require(farm_id, "viewer", "operator")
    root = request.app.state.settings.imagery_dir
    items = []
    if root.is_dir():
        for path in sorted(root.glob("*.mbtiles")):
            if not IDENTIFIER.fullmatch(path.stem):
                continue
            path = dataset(root, path.stem)
            record = metadata(path, fallback_farm_id=farm_id)
            if _matches_farm(record, farm_id):
                ext = "jpg" if record.get("format") in ("jpg", "jpeg") else "png"
                items.append(
                    {
                        **record,
                        "farm_id": farm_id,
                        "id": path.stem,
                        "attribution": html.escape(record["attribution"]),
                        "tiles": [f"/v1/farms/{farm_id}/imagery/{path.stem}/{{z}}/{{x}}/{{y}}.{ext}"],
                    }
                )
    return {
        "items": items,
        "notice": "Chỉ ảnh được nhập trên máy chủ PAW; không tải từ Internet khi vận hành.",
    }


@router.get("/active")
def active_imagery(farm_id: str, request: Request, actor: Principal = Depends(authenticate)):
    actor.require(farm_id, "viewer", "operator")
    configured = request.app.state.settings.active_imagery_ids.get(farm_id)
    notice = "Chưa cài đặt dữ liệu ảnh vệ tinh khu vực"
    if configured:
        try:
            path = dataset(request.app.state.settings.imagery_dir, configured)
            record = metadata(path, fallback_farm_id=farm_id)
        except HTTPException as error:
            if error.status_code not in (404, 422):
                raise
            return {"item": None, "notice": notice}
        if not _matches_farm(record, farm_id):
            return {"item": None, "notice": notice}
        ext = "jpg" if record.get("format") in ("jpg", "jpeg") else "png"
        return {
            "item": {
                **record,
                "farm_id": farm_id,
                "id": configured,
                "attribution": html.escape(record["attribution"]),
                "tiles": [f"/v1/farms/{farm_id}/imagery/{configured}/{{z}}/{{x}}/{{y}}.{ext}"],
            },
            "notice": "",
        }
    items = catalog(farm_id, request, actor)["items"]
    return {
        "item": items[0] if len(items) == 1 else None,
        "notice": "" if len(items) == 1 else notice,
    }


@router.get("/{identifier}/{z}/{x}/{y}.{ext}")
def tile(
    farm_id: str,
    identifier: str,
    z: int,
    x: int,
    y: int,
    ext: str,
    request: Request,
    actor: Principal = Depends(authenticate),
):
    if ext.lower() not in ("png", "jpg", "jpeg", "webp"):
        raise HTTPException(404, "Định dạng tile không được hỗ trợ")
    actor.require(farm_id, "viewer", "operator")
    path = dataset(request.app.state.settings.imagery_dir, identifier)
    record = metadata(path, fallback_farm_id=farm_id)
    if not _matches_farm(record, farm_id):
        raise HTTPException(403, "Ảnh không thuộc trang trại")
    if not record["minzoom"] <= z <= record["maxzoom"] or not (0 <= x < 2**z and 0 <= y < 2**z):
        raise HTTPException(404, "Tile ngoài phạm vi bộ ảnh")

    conn = _get_ro_connection(path)
    row = conn.execute(
        "SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?",
        (z, x, 2**z - 1 - y),
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Tile chưa có trong bộ ảnh")
    media_type = MIME_BY_FORMAT.get(record.get("format", "png"), "image/png")
    return Response(
        bytes(row[0]),
        media_type=media_type,
        headers={
            "Cache-Control": "public, max-age=86400, immutable",
            "Vary": "Authorization",
        },
    )
