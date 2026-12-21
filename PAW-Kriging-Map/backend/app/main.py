import asyncio
import base64
import csv
import io
import json
import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from datetime import datetime
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError, OperationalError

from . import models as m
from .auth import Principal, authenticate, deployment_viewer, digest
from .config import Settings
from .db import database, now, utc
from .field_map import field_payload, point_collection
from .imagery import close_all_imagery_connections
from .imagery import router as imagery_router
from .kriging_service import (
    RASTER_ALPHA,
    calculate_kriging_with_error,
    compute_plot_summary,
    generate_kriging_raster_png,
    geojson_polygon_to_latlng_ring,
    get_polygons_bounds,
    is_point_in_polygon,
    resolve_scale,
    select_single_best_kriging,
)
from .monitor import tick as monitor_tick
from .responses import AckOut, DeploymentOut, HistoryOut, SnapshotOut
from .schemas import (
    DEFAULT_THRESHOLDS,
    UNITS,
    DeploymentStart,
    FarmCreate,
    IngestInput,
    KeyCreate,
    NodeCreate,
    PlotCreate,
    SensorCreate,
    SessionCreate,
    ThresholdUpdate,
)
from .services import (
    active_deployment,
    deployment_json,
    flush_alerts,
    ingest,
    lock_farm,
    measurement_json,
    publish,
    require,
    snapshot,
    start_deployment,
    status_fingerprint,
)


def create_app(settings: Settings | None = None) -> FastAPI:
    config = settings or Settings()
    engine, sessions = database(config.database_url)

    @asynccontextmanager
    async def lifespan(_):
        monitor_task: asyncio.Task[None] | None = None
        if config.monitor_enabled:
            async def _monitor_loop() -> None:
                while True:
                    try:
                        await asyncio.to_thread(monitor_tick, sessions, config, clock())
                    except Exception:
                        pass
                    await asyncio.sleep(config.monitor_interval_seconds)

            monitor_task = asyncio.create_task(_monitor_loop())
        yield
        if monitor_task is not None:
            monitor_task.cancel()
            with suppress(asyncio.CancelledError):
                await monitor_task
        close_all_imagery_connections()
        engine.dispose()

    app = FastAPI(
        title="PAW Mobile Sensor API",
        version="1.0.0",
        lifespan=lifespan,
        description="Node di động GPS, lần đặt node, số đo và SSE. API mới; không thay thế firmware ingest/ACK cũ khi chưa xác minh.",
    )
    app.include_router(imagery_router)
    app.state.settings, app.state.sessions, app.state.engine = config, sessions, engine
    app.state.clock = now
    app.add_middleware(
        CORSMiddleware,
        allow_origins=config.cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "DELETE"],
        allow_headers=["Authorization", "Content-Type", "Last-Event-ID"],
        expose_headers=[
            "X-Bounds-South",
            "X-Bounds-West",
            "X-Bounds-North",
            "X-Bounds-East",
            "X-Kriging-Model",
            "X-Kriging-RMSE",
            "X-Sample-Count",
            "X-Scale-Min",
            "X-Scale-Max",
            "Content-Disposition",
        ],
    )

    @app.exception_handler(IntegrityError)
    async def conflict(_, __):
        return JSONResponse(
            status_code=409,
            content={
                "detail": "Định danh hoặc trạng thái xung đột; dữ liệu không được ghi một phần."
            },
        )

    @app.exception_handler(OperationalError)
    async def unavailable(_, __):
        return JSONResponse(
            status_code=503,
            content={
                "detail": "Database chưa sẵn sàng hoặc đang bận; retry cùng event_id nếu ingest."
            },
            headers={"Retry-After": "2"},
        )

    def db():
        with sessions.begin() as session:
            yield session
            flush_alerts(session, config, clock())

    def clock():
        return utc(app.state.clock())

    Actor = Annotated[Principal, Depends(authenticate)]
    DB = Annotated[object, Depends(db, scope="function")]

    @app.get("/health")
    def health():
        return {"status": "ok", "version": "1.0.0"}

    @app.get("/v1/viewer-bootstrap")
    def viewer_bootstrap(request: Request, response: Response):
        response.headers["Cache-Control"] = "no-store"
        viewer = deployment_viewer(request)
        if not viewer:
            raise HTTPException(
                403, "Ứng dụng chưa được cấp quyền xem. Vui lòng liên hệ quản trị viên."
            )
        with sessions() as session:
            farm = session.get(m.Farm, viewer.farm_id)
            if not farm or farm.source != "sensor":
                raise HTTPException(
                    503, "Khu quan trắc chưa sẵn sàng. Quản trị viên cần hoàn tất bàn giao."
                )
        return {"farm_id": viewer.farm_id}

    @app.get("/ready")
    def ready(session: DB):
        session.execute(select(m.Farm.id).limit(1))
        return {"status": "ready"}

    @app.post("/v1/farms", status_code=201)
    def create_farm(body: FarmCreate, actor: Actor, session: DB):
        if actor.role != "admin":
            raise HTTPException(403, "Chỉ quản trị viên được tạo trang trại")
        farm = m.Farm(**body.model_dump(), thresholds=DEFAULT_THRESHOLDS)
        session.add(farm)
        session.flush()
        publish(session, farm.id, "farm.created")
        return {"id": farm.id, "source": farm.source}

    @app.get("/v1/farms")
    def list_farms(actor: Actor, session: DB):
        query = select(m.Farm).order_by(m.Farm.id)
        if actor.role != "admin":
            query = query.where(m.Farm.id == actor.farm_id)
        return [{"id": f.id, "name": f.name, "source": f.source} for f in session.scalars(query)]

    @app.post("/v1/farms/{farm_id}/keys", status_code=201)
    def create_key(farm_id: str, body: KeyCreate, actor: Actor, session: DB):
        if actor.role != "admin":
            raise HTTPException(403, "Chỉ quản trị viên được cấp key")
        require(session, m.Farm, farm_id)
        token = secrets.token_urlsafe(40)
        key = m.ApiKey(token_hash=digest(token), role=body.role, farm_id=farm_id)
        session.add(key)
        session.flush()
        return JSONResponse(
            status_code=201,
            content={"id": key.id, "token": token, "role": key.role, "farm_id": farm_id},
            headers={"Cache-Control": "no-store"},
        )

    @app.delete("/v1/farms/{farm_id}/keys/{key_id}", status_code=204)
    def revoke_key(farm_id: str, key_id: str, actor: Actor, session: DB):
        if actor.role != "admin":
            raise HTTPException(403, "Chỉ quản trị viên được thu hồi key")
        key = require(session, m.ApiKey, key_id)
        if key.farm_id != farm_id:
            raise HTTPException(404, "Không tìm thấy key")
        key.active = False

    @app.post("/v1/farms/{farm_id}/plots", status_code=201)
    def create_plot(farm_id: str, body: PlotCreate, actor: Actor, session: DB):
        actor.require(farm_id, "operator")
        lock_farm(session, farm_id)
        session.add(m.Plot(farm_id=farm_id, **body.model_dump()))
        publish(session, farm_id, "plot.created", plot_id=body.id)
        return {"id": body.id}

    @app.patch("/v1/farms/{farm_id}/thresholds")
    def thresholds(farm_id: str, body: ThresholdUpdate, actor: Actor, session: DB):
        actor.require(farm_id, "operator")
        farm = lock_farm(session, farm_id)
        farm.thresholds = body.model_dump(mode="json")
        publish(session, farm_id, "thresholds.changed")
        return {
            "thresholds": farm.thresholds,
            "notice": "Ngưỡng giám sát; không phải khuyến nghị tưới.",
        }

    @app.post("/v1/farms/{farm_id}/nodes", status_code=201)
    def create_node(farm_id: str, body: NodeCreate, actor: Actor, session: DB):
        actor.require(farm_id, "operator")
        lock_farm(session, farm_id)
        session.add(m.Node(farm_id=farm_id, **body.model_dump()))
        publish(session, farm_id, "node.created", node_id=body.id)
        return {"id": body.id}

    @app.post("/v1/nodes/{node_id}/sensors", status_code=201)
    def create_sensor(node_id: str, body: SensorCreate, actor: Actor, session: DB):
        node = require(session, m.Node, node_id)
        actor.require(node.farm_id, "operator")
        lock_farm(session, node.farm_id)
        session.add(
            m.Sensor(
                node_id=node_id,
                unit=body.unit or UNITS[body.metric],
                **body.model_dump(exclude={"unit"}),
            )
        )
        publish(session, node.farm_id, "sensor.created", node_id=node.id)
        return {"id": body.id}

    @app.get("/v1/gateway/nodes/{node_id}/deployment")
    def gateway_deployment(node_id: str, actor: Actor, session: DB):
        if actor.role != "gateway":
            raise HTTPException(403, "Cần gateway key")
        node = require(session, m.Node, node_id)
        actor.require(node.farm_id, "gateway")
        current = active_deployment(session, node_id)
        return {
            "node_id": node_id,
            "active_deployment": deployment_json(current) if current else None,
            "notice": "Chỉ áp dụng cho số đo tương lai đúng khoảng thời gian; không sửa deployment ID của gói đã buffer.",
        }

    @app.post("/v1/gateway/ingest", response_model=AckOut)
    def receive(body: IngestInput, actor: Actor, session: DB):
        if actor.role != "gateway" or not actor.farm_id:
            raise HTTPException(403, "Ingest chỉ chấp nhận gateway key có phạm vi trang trại")
        result = ingest(session, actor.id, actor.farm_id, body, clock(), config)
        # ACK is returned only after commit. Failed persistence MUST NOT yield accepted.
        flush_alerts(session, config, clock())
        session.commit()
        return result

    @app.post("/v1/nodes/{node_id}/deployments", status_code=201, response_model=DeploymentOut)
    def place(node_id: str, body: DeploymentStart, actor: Actor, session: DB):
        node = require(session, m.Node, node_id)
        actor.require(node.farm_id, "operator")
        return deployment_json(start_deployment(session, node, body, actor, config, clock()))

    @app.post("/v1/nodes/{node_id}/withdraw")
    def withdraw(node_id: str, actor: Actor, session: DB):
        node = require(session, m.Node, node_id)
        actor.require(node.farm_id, "operator")
        lock_farm(session, node.farm_id)
        deployment = active_deployment(session, node_id)
        if not deployment:
            raise HTTPException(409, "Node chưa có lần đặt đang hoạt động")
        deployment.ended_at, deployment.active_node_id = clock(), None
        publish(session, node.farm_id, "deployment.ended", node_id=node_id)
        return deployment_json(deployment)

    @app.get("/v1/nodes/{node_id}/deployments")
    def deployments(
        node_id: str,
        actor: Actor,
        session: DB,
        limit: int = Query(100, ge=1, le=1000),
        offset: int = Query(0, ge=0, le=100000),
    ):
        node = require(session, m.Node, node_id)
        actor.require(node.farm_id, "viewer", "operator")
        rows = session.scalars(
            select(m.Deployment)
            .where(m.Deployment.node_id == node_id)
            .order_by(m.Deployment.started_at.desc(), m.Deployment.id.desc())
            .limit(limit)
            .offset(offset)
        )
        return [deployment_json(d) for d in rows]

    @app.get("/v1/nodes/{node_id}/positions")
    def positions(
        node_id: str,
        actor: Actor,
        session: DB,
        limit: int = Query(100, ge=1, le=1000),
        offset: int = Query(0, ge=0, le=100000),
    ):
        node = require(session, m.Node, node_id)
        actor.require(node.farm_id, "viewer", "operator")
        rows = session.scalars(
            select(m.Position)
            .where(m.Position.node_id == node_id)
            .order_by(m.Position.observed_at.desc(), m.Position.id.desc())
            .limit(limit)
            .offset(offset)
        )
        return [
            {
                "id": p.id,
                "latitude": p.latitude,
                "longitude": p.longitude,
                "accuracy_m": p.accuracy_m,
                "observed_at": utc(p.observed_at).isoformat(),
            }
            for p in rows
        ]

    @app.post("/v1/farms/{farm_id}/measurement-sessions", status_code=201)
    def create_measurement_session(farm_id: str, body: SessionCreate, actor: Actor, session: DB):
        actor.require(farm_id, "operator")
        lock_farm(session, farm_id)
        plot = require(session, m.Plot, body.plot_id)
        if plot.farm_id != farm_id:
            raise HTTPException(422, "Vùng không thuộc trang trại")
        session.add(m.MeasurementSession(farm_id=farm_id, **body.model_dump()))
        publish(session, farm_id, "measurement_session.created", session_id=body.id)
        return {"id": body.id, "measurement_phase": "PRE_PAW"}

    def read_snapshot(farm_id, include_points=False):
        with sessions.begin() as session:
            data = snapshot(session, farm_id, config, clock())
            if include_points:
                if data["farm"]["source"] != "sensor":
                    raise HTTPException(409, "Bản đồ GPS thực không sử dụng dữ liệu mô phỏng")
                return field_payload(session, data)
            return data

    @app.get("/v1/farms/{farm_id}/map", response_model=SnapshotOut)
    def map_snapshot(farm_id: str, actor: Actor, response: Response):
        actor.require(farm_id, "viewer", "operator")
        response.headers["Cache-Control"] = "no-store"
        return read_snapshot(farm_id)

    @app.get("/v1/farms/{farm_id}/map-points")
    def map_points(
        farm_id: str,
        actor: Actor,
        session: DB,
        limit: int = Query(1000, ge=1, le=10000),
        after: str | None = Query(None, max_length=80),
    ):
        actor.require(farm_id, "viewer", "operator")
        farm = lock_farm(session, farm_id)
        if farm.source != "sensor":
            raise HTTPException(409, "Bản đồ GPS thực không sử dụng dữ liệu mô phỏng")
        return point_collection(session, farm_id, limit, after)


    def _historical_samples(
        farm_id: str,
        metric: Literal["air_temperature", "air_humidity", "soil_moisture", "soil_ph"],
        depth_cm: float | None,
        at: datetime,
    ) -> list[dict]:
        if at.tzinfo is None:
            raise HTTPException(422, "Thời gian truy vấn cần UTC offset")
        target_utc = utc(at)
        with sessions() as session:
            query = select(m.Measurement).where(
                m.Measurement.farm_id == farm_id,
                m.Measurement.metric == metric,
                m.Measurement.quality == "valid",
                m.Measurement.observed_at <= target_utc,
            )
            if metric.startswith("soil_") and depth_cm is not None:
                query = query.where(m.Measurement.depth_cm == depth_cm)
            rows = list(
                session.scalars(
                    query.order_by(m.Measurement.observed_at.desc(), m.Measurement.id.desc())
                )
            )
            latest_by_node: dict[str, m.Measurement] = {}
            for r in rows:
                if r.node_id not in latest_by_node:
                    latest_by_node[r.node_id] = r
            dep_ids = {r.deployment_id for r in latest_by_node.values() if r.deployment_id}
            dep_coords: dict[str, tuple[float, float]] = {}
            if dep_ids:
                dep_rows = session.execute(
                    select(m.Deployment.id, m.Position.latitude, m.Position.longitude)
                    .join(m.Position, m.Deployment.position_id == m.Position.id)
                    .where(m.Deployment.id.in_(dep_ids))
                ).all()
                dep_coords = {row[0]: (float(row[1]), float(row[2])) for row in dep_rows}

            samples = []
            for nid, r in latest_by_node.items():
                coords = dep_coords.get(r.deployment_id) if r.deployment_id else None
                if coords is not None:
                    samples.append(
                        {
                            "id": nid,
                            "lat": coords[0],
                            "lng": coords[1],
                            "value": float(r.value),
                        }
                    )
            return samples

    def _kriging_context(
        farm_id: str,
        metric: Literal["air_temperature", "air_humidity", "soil_moisture", "soil_ph"],
        depth_cm: float | None,
        plot_id: str | None = None,
        at: datetime | None = None,
    ):
        data = read_snapshot(farm_id)
        plots = data["plots"]
        if plot_id:
            plots = [p for p in plots if p["id"] == plot_id]
        polygons = [
            ring
            for p in plots
            if (ring := geojson_polygon_to_latlng_ring(p["geometry"])) and len(ring) >= 3
        ]

        if at is not None:
            samples = _historical_samples(farm_id, metric, depth_cm, at)
            vmin, vmax = resolve_scale(metric, data["farm"].get("thresholds"))
            return data, plots, polygons, samples, vmin, vmax

        samples = []
        seen_ids = set()
        for pt in data["heat_points"]:
            if pt["metric"] != metric:
                continue
            if metric.startswith("soil_") and depth_cm is not None and pt.get("depth_cm") != depth_cm:
                continue
            if pt.get("quality") != "valid":
                continue
            samples.append(
                {
                    "id": pt["node_id"],
                    "lat": float(pt["latitude"]),
                    "lng": float(pt["longitude"]),
                    "value": float(pt["value"]),
                }
            )
            seen_ids.add(pt["node_id"])

        if not samples:
            node_pos = {n["id"]: n["position"] for n in data["nodes"] if n.get("position")}
            for item in data["latest"]:
                if item["metric"] != metric or item.get("quality") != "valid":
                    continue
                if metric.startswith("soil_") and depth_cm is not None and item.get("depth_cm") != depth_cm:
                    continue
                pos = node_pos.get(item["node_id"])
                if pos and item["node_id"] not in seen_ids:
                    samples.append(
                        {
                            "id": item["node_id"],
                            "lat": float(pos["latitude"]),
                            "lng": float(pos["longitude"]),
                            "value": float(item["value"]),
                        }
                    )
                    seen_ids.add(item["node_id"])

        vmin, vmax = resolve_scale(metric, data["farm"].get("thresholds"))
        return data, plots, polygons, samples, vmin, vmax

    @app.get("/v1/farms/{farm_id}/interpolation/meta")
    def interpolation_meta(
        farm_id: str,
        actor: Actor,
        metric: Literal["air_temperature", "air_humidity", "soil_moisture", "soil_ph"] = "soil_moisture",
        depth_cm: float | None = Query(None, ge=0, le=300),
        plot_id: str | None = None,
        vmin: float | None = None,
        vmax: float | None = None,
        at: datetime | None = None,
    ):
        actor.require(farm_id, "viewer", "operator")
        data, _, polygons, samples, default_vmin, default_vmax = _kriging_context(
            farm_id, metric, depth_cm, plot_id, at=at
        )
        if vmin is None or vmax is None or vmax <= vmin:
            vmin, vmax = default_vmin, default_vmax
        bounds = get_polygons_bounds(polygons)
        bundle = select_single_best_kriging(samples, polygons) if len(samples) >= 2 else None
        return {
            "metric": metric,
            "unit": UNITS[metric],
            "depth_cm": depth_cm,
            "bounds": bounds,
            "scale_min": vmin,
            "scale_max": vmax,
            "sample_count": len(samples),
            "model": bundle["model"] if bundle else ("single-station" if len(samples) == 1 else None),
            "best_rmse": bundle["best_rmse"] if bundle else None,
            "rmses": bundle["rmses"] if bundle else {},
            "engine": bundle["engine"] if bundle else None,
            "reference_time": utc(at).isoformat() if at is not None else data["reference_time"],
        }

    @app.get("/v1/farms/{farm_id}/interpolation/raster.png")
    def interpolation_raster(
        farm_id: str,
        actor: Actor,
        metric: Literal["air_temperature", "air_humidity", "soil_moisture", "soil_ph"] = "soil_moisture",
        depth_cm: float | None = Query(None, ge=0, le=300),
        plot_id: str | None = None,
        size: int = Query(240, ge=60, le=500),
        alpha: int = Query(RASTER_ALPHA, ge=0, le=255),
        vmin: float | None = None,
        vmax: float | None = None,
        mode: Literal["value", "variance"] = "value",
        at: datetime | None = None,
    ):
        actor.require(farm_id, "viewer", "operator")
        _, _, polygons, samples, default_vmin, default_vmax = _kriging_context(
            farm_id, metric, depth_cm, plot_id, at=at
        )
        if vmin is None or vmax is None or vmax <= vmin:
            vmin, vmax = default_vmin, default_vmax
        png_bytes, bounds, bundle = generate_kriging_raster_png(
            samples=samples,
            polygons=polygons,
            width=size,
            height=size,
            vmin=vmin,
            vmax=vmax,
            alpha=alpha,
            mode=mode,
        )
        headers = {
            "Cache-Control": "private, max-age=30",
            "X-Sample-Count": str(len(samples)),
            "X-Scale-Min": str(vmin),
            "X-Scale-Max": str(vmax),
            "X-Kriging-Model": str(bundle["model"]) if bundle else "none",
            "X-Kriging-RMSE": str(bundle["best_rmse"]) if bundle and bundle.get("best_rmse") is not None else "",
        }
        if bounds:
            headers.update(
                {
                    "X-Bounds-South": str(bounds["south"]),
                    "X-Bounds-West": str(bounds["west"]),
                    "X-Bounds-North": str(bounds["north"]),
                    "X-Bounds-East": str(bounds["east"]),
                }
            )
        return Response(content=png_bytes, media_type="image/png", headers=headers)

    @app.get("/v1/farms/{farm_id}/interpolation/value")
    def interpolation_value(
        farm_id: str,
        actor: Actor,
        lat: float = Query(..., ge=-85, le=85),
        lng: float = Query(..., ge=-180, le=180),
        metric: Literal["air_temperature", "air_humidity", "soil_moisture", "soil_ph"] = "soil_moisture",
        depth_cm: float | None = Query(None, ge=0, le=300),
        at: datetime | None = None,
    ):
        actor.require(farm_id, "viewer", "operator")
        data, plots, polygons, samples, vmin, vmax = _kriging_context(
            farm_id, metric, depth_cm, at=at
        )

        matched_plot = None
        for p in plots:
            ring = geojson_polygon_to_latlng_ring(p["geometry"])
            if is_point_in_polygon(lat, lng, ring):
                matched_plot = p
                break

        if matched_plot is None:
            return {
                "lat": lat,
                "lng": lng,
                "in_field": False,
                "metric": metric,
                "unit": UNITS[metric],
                "depth_cm": depth_cm,
                "value": None,
                "std_error": None,
                "point_status": None,
                "kriging_model": None,
                "rmse": None,
                "rmses": {},
                "sample_count": len(samples),
                "scale_min": vmin,
                "scale_max": vmax,
                "plot": None,
            }

        value, std_err, bundle = calculate_kriging_with_error(lat, lng, samples, polygons)
        rounded_val = round(float(value), 1) if value is not None else None
        rounded_err = round(float(std_err), 2) if std_err is not None else None
        low, high = data["farm"]["thresholds"][metric]
        point_status = None
        if rounded_val is not None:
            point_status = "warning" if (rounded_val < low or rounded_val > high) else "normal"

        plot_summary = compute_plot_summary(matched_plot, data, metric, depth_cm)
        return {
            "lat": lat,
            "lng": lng,
            "in_field": True,
            "metric": metric,
            "unit": UNITS[metric],
            "depth_cm": depth_cm,
            "value": rounded_val,
            "std_error": rounded_err,
            "point_status": point_status,
            "kriging_model": bundle["model"] if bundle else None,
            "rmse": bundle.get("best_rmse") if bundle else None,
            "rmses": bundle.get("rmses", {}) if bundle else {},
            "sample_count": len(samples),
            "scale_min": vmin,
            "scale_max": vmax,
            "plot": plot_summary,
        }

    @app.get("/v1/farms/{farm_id}/alerts")
    def alerts(farm_id: str, actor: Actor):
        actor.require(farm_id, "viewer", "operator")
        data = read_snapshot(farm_id)
        return {
            "reference_time": data["reference_time"],
            "items": data["alerts"],
            "notice": "Cảnh báo giám sát hiện tại; không tự khuyến nghị tưới.",
        }

    @app.get("/v1/farms/{farm_id}/alert-history")
    def alert_history(
        farm_id: str,
        actor: Actor,
        session: DB,
        limit: int = Query(100, ge=1, le=1000),
        offset: int = Query(0, ge=0, le=100000),
    ):
        actor.require(farm_id, "viewer", "operator")
        rows = session.scalars(
            select(m.Alert)
            .where(m.Alert.farm_id == farm_id)
            .order_by(m.Alert.opened_at.desc(), m.Alert.id.desc())
            .limit(limit)
            .offset(offset)
        )
        return [
            {
                "id": r.id,
                "kind": r.kind,
                "payload": r.payload,
                "opened_at": utc(r.opened_at).isoformat(),
                "resolved_at": utc(r.resolved_at).isoformat() if r.resolved_at else None,
                "acknowledged_at": utc(r.acknowledged_at).isoformat()
                if r.acknowledged_at
                else None,
            }
            for r in rows
        ]

    @app.post("/v1/farms/{farm_id}/alerts/{alert_id}/acknowledge")
    def acknowledge(farm_id: str, alert_id: str, actor: Actor, session: DB):
        actor.require(farm_id, "operator")
        lock_farm(session, farm_id)
        alert = require(session, m.Alert, alert_id)
        if alert.farm_id != farm_id:
            raise HTTPException(404, "Không tìm thấy cảnh báo")
        if alert.acknowledged_at is None:
            alert.acknowledged_at, alert.acknowledged_by = clock(), actor.id
        publish(session, farm_id, "alert.acknowledged", alert_id=alert.id)
        return {"id": alert.id, "acknowledged_at": utc(alert.acknowledged_at).isoformat()}

    @app.post("/v1/farms/{farm_id}/demo/scenario")
    def trigger_demo_scenario(
        farm_id: str,
        actor: Actor,
        session: DB,
        scenario: Literal[
            "NORMAL",
            "DROUGHT_GRADIENT",
            "LOW_SOIL_MOISTURE",
            "HIGH_AIR_TEMPERATURE",
            "SENSOR_OFFLINE",
        ] = "NORMAL",
        target_node: str = "NODE-09",
    ):
        if not config.demo_controls_enabled:
            raise HTTPException(403, "Bảng điều khiển demo chưa được bật trên máy chủ")
        actor.require(farm_id, "viewer", "operator")
        farm = lock_farm(session, farm_id)
        current = clock()
        nodes = list(session.scalars(select(m.Node).where(m.Node.farm_id == farm_id)))
        updated_nodes = 0
        for idx, node in enumerate(nodes):
            dep = active_deployment(session, node.id)
            if not dep:
                continue
            if scenario == "SENSOR_OFFLINE" and node.id == target_node:
                from datetime import timedelta

                node.last_seen_at = current - timedelta(seconds=config.offline_after_seconds + 120)
                continue
            node.last_seen_at = current
            sensors = list(session.scalars(select(m.Sensor).where(m.Sensor.node_id == node.id)))
            for sensor in sensors:
                val: float
                if sensor.metric == "soil_moisture":
                    base = 54.0 + ((idx % 4) - 1.5) * 4.5
                    if scenario == "DROUGHT_GRADIENT":
                        val = 31.0 + idx * 3.8
                    elif scenario == "LOW_SOIL_MOISTURE" and node.id == target_node:
                        val = 30.5
                    else:
                        val = base
                    val = round(max(15.0, min(85.0, val)), 1)
                elif sensor.metric == "air_temperature":
                    val = 35.8 if scenario == "HIGH_AIR_TEMPERATURE" else round(27.5 + (idx % 3) * 1.1, 1)
                elif sensor.metric == "air_humidity":
                    val = round(74.0 - (idx % 3) * 3.5, 1)
                else:
                    val = round(6.2 + (idx % 4) * 0.15, 2)
                session.add(
                    m.Measurement(
                        farm_id=farm_id,
                        node_id=node.id,
                        sensor_id=sensor.id,
                        deployment_id=dep.id,
                        plot_id=dep.plot_id,
                        metric=sensor.metric,
                        unit=sensor.unit,
                        depth_cm=sensor.depth_cm,
                        value=val,
                        calibrated=sensor.calibrated,
                        quality="valid",
                        phase="PRE_PAW",
                        source=farm.source,
                        observed_at=current,
                        received_at=current,
                    )
                )
            updated_nodes += 1
        publish(session, farm_id, "demo.scenario", scenario=scenario)
        return {"farm_id": farm_id, "scenario": scenario, "updated_nodes": updated_nodes}

    @app.get("/v1/farms/{farm_id}/measurements", response_model=HistoryOut)
    def history(
        farm_id: str,
        actor: Actor,
        session: DB,
        node_id: str | None = None,
        plot_id: str | None = None,
        deployment_id: str | None = None,
        sensor_id: str | None = None,
        metric: Literal["air_temperature", "air_humidity", "soil_moisture", "soil_ph"]
        | None = None,
        depth_cm: float | None = Query(None, ge=0, le=300),
        phase: Literal["ALL", "PRE_PAW", "UNKNOWN"] = "ALL",
        start: datetime | None = None,
        end: datetime | None = None,
        limit: int = Query(100, ge=1, le=1000),
        cursor: str | None = Query(None, max_length=512),
    ):
        actor.require(farm_id, "viewer", "operator")
        require(session, m.Farm, farm_id)
        for value in (start, end):
            if value and value.tzinfo is None:
                raise HTTPException(422, "Thời gian truy vấn cần UTC offset")
        if start and end and start >= end:
            raise HTTPException(422, "start phải trước end")
        query = select(m.Measurement).where(m.Measurement.farm_id == farm_id)
        for field, value in {
            "node_id": node_id,
            "plot_id": plot_id,
            "deployment_id": deployment_id,
            "sensor_id": sensor_id,
            "metric": metric,
            "depth_cm": depth_cm,
        }.items():
            if value is not None:
                query = query.where(getattr(m.Measurement, field) == value)
        if phase != "ALL":
            query = query.where(m.Measurement.phase == phase)
        if start:
            query = query.where(m.Measurement.observed_at >= start)
        if end:
            query = query.where(m.Measurement.observed_at < end)
        if cursor:
            try:
                payload = json.loads(base64.urlsafe_b64decode(cursor.encode()))
                before, identifier = datetime.fromisoformat(payload[0]), payload[1]
                if before.tzinfo is None or not isinstance(identifier, str):
                    raise ValueError
            except (ValueError, TypeError, IndexError, KeyError):
                raise HTTPException(422, "Cursor không hợp lệ") from None
            query = query.where(
                (m.Measurement.observed_at < before)
                | ((m.Measurement.observed_at == before) & (m.Measurement.id < identifier))
            )
        rows = list(
            session.scalars(
                query.order_by(m.Measurement.observed_at.desc(), m.Measurement.id.desc()).limit(
                    limit + 1
                )
            )
        )
        more = len(rows) > limit
        rows = rows[:limit]
        next_cursor = (
            base64.urlsafe_b64encode(
                json.dumps([utc(rows[-1].observed_at).isoformat(), rows[-1].id]).encode()
            ).decode()
            if more
            else None
        )
        return {"items": [measurement_json(r) for r in rows], "next_cursor": next_cursor}

    @app.get("/v1/farms/{farm_id}/measurements/export")
    def export_measurements(
        farm_id: str,
        actor: Actor,
        session: DB,
        format: Literal["csv", "geojson"] = "csv",
        node_id: str | None = None,
        plot_id: str | None = None,
        metric: Literal["air_temperature", "air_humidity", "soil_moisture", "soil_ph"]
        | None = None,
        depth_cm: float | None = Query(None, ge=0, le=300),
        limit: int = Query(1000, ge=1, le=5000),
    ):
        actor.require(farm_id, "viewer", "operator")
        require(session, m.Farm, farm_id)
        query = select(m.Measurement).where(m.Measurement.farm_id == farm_id)
        for field, value in {
            "node_id": node_id,
            "plot_id": plot_id,
            "metric": metric,
            "depth_cm": depth_cm,
        }.items():
            if value is not None:
                query = query.where(getattr(m.Measurement, field) == value)
        rows = list(
            session.scalars(
                query.order_by(m.Measurement.observed_at.desc(), m.Measurement.id.desc()).limit(
                    limit
                )
            )
        )
        dep_ids = {r.deployment_id for r in rows if r.deployment_id}
        dep_coords: dict[str, tuple[float, float]] = {}
        if dep_ids:
            dep_rows = session.execute(
                select(m.Deployment.id, m.Position.latitude, m.Position.longitude)
                .join(m.Position, m.Deployment.position_id == m.Position.id)
                .where(m.Deployment.id.in_(dep_ids))
            ).all()
            dep_coords = {row[0]: (float(row[1]), float(row[2])) for row in dep_rows}

        safe_farm = "".join(c if c.isalnum() or c in "-_" else "_" for c in farm_id)
        if format == "geojson":
            features = []
            for r in rows:
                coords = dep_coords.get(r.deployment_id) if r.deployment_id else None
                item = measurement_json(r)
                features.append(
                    {
                        "type": "Feature",
                        "id": r.id,
                        "geometry": {
                            "type": "Point",
                            "coordinates": [coords[1], coords[0]],
                        }
                        if coords
                        else None,
                        "properties": item,
                    }
                )
            payload = {
                "type": "FeatureCollection",
                "farm_id": farm_id,
                "count": len(features),
                "features": features,
            }
            return Response(
                content=json.dumps(payload, ensure_ascii=False, indent=2),
                media_type="application/geo+json; charset=utf-8",
                headers={
                    "Content-Disposition": f'attachment; filename="{safe_farm}-measurements.geojson"',
                    "Cache-Control": "no-store",
                },
            )

        buf = io.StringIO()
        buf.write("\ufeff")
        writer = csv.writer(buf)
        writer.writerow(
            [
                "id",
                "observed_at",
                "node_id",
                "plot_id",
                "sensor_id",
                "metric",
                "depth_cm",
                "value",
                "unit",
                "quality",
                "phase",
                "source",
                "latitude",
                "longitude",
            ]
        )
        for r in rows:
            coords = dep_coords.get(r.deployment_id) if r.deployment_id else None
            writer.writerow(
                [
                    r.id,
                    utc(r.observed_at).isoformat(),
                    r.node_id,
                    r.plot_id or "",
                    r.sensor_id,
                    r.metric,
                    "" if r.depth_cm is None else r.depth_cm,
                    r.value,
                    r.unit,
                    r.quality,
                    r.phase,
                    r.source,
                    "" if coords is None else coords[0],
                    "" if coords is None else coords[1],
                ]
            )
        return Response(
            content=buf.getvalue().encode("utf-8"),
            media_type="text/csv; charset=utf-8",
            headers={
                "Content-Disposition": f'attachment; filename="{safe_farm}-measurements.csv"',
                "Cache-Control": "no-store",
            },
        )

    @app.get("/v1/farms/{farm_id}/events", response_class=StreamingResponse)
    async def events(
        farm_id: str,
        request: Request,
        actor: Actor,
        since: int | None = Query(None, ge=0, le=9223372036854775807),
        last_event_id: str | None = Header(None, max_length=20),
        include_map_points: bool = False,
    ):
        actor.require(farm_id, "viewer", "operator")
        if last_event_id is not None:
            if not last_event_id.isdecimal() or int(last_event_id) > 9223372036854775807:
                raise HTTPException(422, "Last-Event-ID không hợp lệ")
            since = int(last_event_id)
        initial = await asyncio.to_thread(read_snapshot, farm_id, include_map_points)
        if since is not None and since > initial["cursor"]:
            raise HTTPException(409, "Cursor không thuộc lịch sử hiện tại; cần lấy snapshot mới")

        def key_active():
            if actor.id == "deployment-viewer":
                return deployment_viewer(request) == actor
            if actor.role == "admin":
                return True
            with sessions() as session:
                key = session.get(m.ApiKey, actor.id)
                return bool(key and key.active)

        async def stream() -> AsyncIterator[str]:
            data = initial
            fingerprint = status_fingerprint(initial) if (since is not None and since == initial["cursor"] and since > 0) else ""
            cursor = initial["cursor"] if (since is not None and since == initial["cursor"] and since > 0) else -1
            heartbeat = 0
            while not await request.is_disconnected():
                if not await asyncio.to_thread(key_active):
                    yield "event: auth.revoked\ndata: {}\n\n"
                    return
                stamp = status_fingerprint(data)
                if data["cursor"] != cursor or stamp != fingerprint:
                    cursor, fingerprint = data["cursor"], stamp
                    # Authoritative replacement snapshot: coalesces events, survives
                    # restarts, and never requires one REST GET per sensor message.
                    yield f"id: {cursor}\nevent: snapshot\ndata: {json.dumps(data, ensure_ascii=False, allow_nan=False)}\n\n"
                heartbeat += config.sse_poll_seconds
                if heartbeat >= 15:
                    yield ": heartbeat\n\n"
                    heartbeat = 0
                await asyncio.sleep(config.sse_poll_seconds)
                data = await asyncio.to_thread(read_snapshot, farm_id, include_map_points)

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )

    if config.frontend_dist is not None:
        root = config.frontend_dist.resolve()
        if not (root / "index.html").is_file():
            raise RuntimeError("PAW_FRONTEND_DIST chưa có Vite build index.html")
        app.mount("/assets", StaticFiles(directory=root / "assets"), name="frontend-assets")

        @app.get("/{page:path}", include_in_schema=False)
        def spa(page: str):
            if page.startswith(("v1/", "assets/")):
                raise HTTPException(404, "Không tìm thấy tài nguyên")
            return FileResponse(root / "index.html", headers={"Cache-Control": "no-cache"})

    return app
