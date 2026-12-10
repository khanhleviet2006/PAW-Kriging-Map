"""Khởi tạo sẵn khu quan trắc mẫu theo bản đồ ban-do-6.mbtiles và 9 trạm cảm biến từ App 2."""

from __future__ import annotations

import argparse
import sys
from datetime import timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from sqlalchemy import select

from app import models as m
from app.config import Settings
from app.db import Base, database, now
from app.schemas import DEFAULT_THRESHOLDS

APP2_FIELD_POLYGON_GEOJSON = {
    "type": "Polygon",
    "coordinates": [
        [
            [105.995322, 20.322447],
            [105.996089, 20.322758],
            [105.997100, 20.321114],
            [105.996192, 20.320744],
            [105.995322, 20.322447],
        ]
    ],
}

APP2_SENSOR_NODES = [
    {"id": "NODE-01", "name": "Node 01", "type": "soil", "lat": 20.32200, "lng": 105.99580, "soil_moisture": 52.0},
    {"id": "NODE-02", "name": "Node 02", "type": "soil", "lat": 20.32210, "lng": 105.99600, "soil_moisture": 48.0},
    {"id": "NODE-03", "name": "Node 03", "type": "soil", "lat": 20.32217, "lng": 105.99622, "soil_moisture": 55.0},
    {"id": "NODE-04", "name": "Node 04", "type": "soil", "lat": 20.32170, "lng": 105.99600, "soil_moisture": 65.0},
    {"id": "NODE-05", "name": "Node 05", "type": "air", "lat": 20.32180, "lng": 105.99620, "air_temperature": 28.6, "air_humidity": 74.0},
    {"id": "NODE-06", "name": "Node 06", "type": "soil", "lat": 20.32189, "lng": 105.99639, "soil_moisture": 58.0},
    {"id": "NODE-07", "name": "Node 07", "type": "soil", "lat": 20.32140, "lng": 105.99620, "soil_moisture": 60.0},
    {"id": "NODE-08", "name": "Node 08", "type": "soil", "lat": 20.32147, "lng": 105.99639, "soil_moisture": 50.0},
    {"id": "NODE-09", "name": "Node 09", "type": "soil", "lat": 20.32150, "lng": 105.99658, "soil_moisture": 45.0},
]


def seed(farm_id: str = "DOI-CHE", farm_name: str = "Khu quan trắc PAW", refresh_timestamps: bool = False):
    settings = Settings()
    engine, sessions = database(settings.database_url)
    Base.metadata.create_all(engine)

    stamp = now()
    started = stamp - timedelta(minutes=15)

    with sessions.begin() as session:
        farm = session.get(m.Farm, farm_id)
        if farm is None:
            thresholds = {**DEFAULT_THRESHOLDS, "soil_moisture": [40, 70]}
            farm = m.Farm(id=farm_id, name=farm_name, source="sensor", thresholds=thresholds)
            session.add(farm)
            session.flush()
            print(f"[Seed] Đã tạo trang trại '{farm_id}' ({farm_name}).")
        elif not refresh_timestamps:
            existing_nodes = session.scalars(select(m.Node).where(m.Node.farm_id == farm_id)).all()
            if existing_nodes:
                print(f"[Seed] Trang trại '{farm_id}' đã có {len(existing_nodes)} trạm; giữ nguyên dữ liệu hiện có.")
                return

        plot_id = "O-DAT-01"
        plot = session.get(m.Plot, plot_id)
        if plot is None:
            plot = m.Plot(
                id=plot_id,
                farm_id=farm_id,
                name="Ô đất 01 — Khu vực bản đồ 6",
                geometry=APP2_FIELD_POLYGON_GEOJSON,
            )
            session.add(plot)
            session.flush()

        for item in APP2_SENSOR_NODES:
            node_id = item["id"]
            node = session.get(m.Node, node_id)
            if node is None:
                node = m.Node(
                    id=node_id,
                    farm_id=farm_id,
                    name=item["name"],
                    interval_seconds=600,
                    last_seen_at=stamp,
                )
                session.add(node)
                session.flush()
            else:
                node.last_seen_at = stamp

            active_dep = session.scalar(
                select(m.Deployment).where(m.Deployment.active_node_id == node_id)
            )
            if active_dep is None:
                pos = m.Position(
                    node_id=node_id,
                    latitude=item["lat"],
                    longitude=item["lng"],
                    accuracy_m=2.5,
                    observed_at=started,
                    received_at=started,
                )
                session.add(pos)
                session.flush()
                active_dep = m.Deployment(
                    node_id=node_id,
                    active_node_id=node_id,
                    plot_id=plot_id,
                    position_id=pos.id,
                    started_at=started,
                    stable_at=started,
                    ended_at=None,
                    confirmed_by="seed-app2",
                )
                session.add(active_dep)
                session.flush()

            if item["type"] == "soil":
                sensor_id = f"{node_id}-SOIL20"
                if session.get(m.Sensor, sensor_id) is None:
                    session.add(
                        m.Sensor(
                            id=sensor_id,
                            node_id=node_id,
                            metric="soil_moisture",
                            unit="%",
                            depth_cm=20.0,
                            calibrated=True,
                        )
                    )
                    session.flush()
                session.add(
                    m.Measurement(
                        farm_id=farm_id,
                        node_id=node_id,
                        sensor_id=sensor_id,
                        deployment_id=active_dep.id,
                        plot_id=plot_id,
                        metric="soil_moisture",
                        unit="%",
                        depth_cm=20.0,
                        value=item["soil_moisture"],
                        calibrated=True,
                        quality="valid",
                        phase="PRE_PAW",
                        source="sensor",
                        observed_at=stamp,
                        received_at=stamp,
                    )
                )
            else:
                for metric, unit, val in [
                    ("air_temperature", "°C", item["air_temperature"]),
                    ("air_humidity", "%RH", item["air_humidity"]),
                ]:
                    sensor_id = f"{node_id}-{metric.upper()}"
                    if session.get(m.Sensor, sensor_id) is None:
                        session.add(
                            m.Sensor(
                                id=sensor_id,
                                node_id=node_id,
                                metric=metric,
                                unit=unit,
                                depth_cm=None,
                                calibrated=True,
                            )
                        )
                        session.flush()
                    session.add(
                        m.Measurement(
                            farm_id=farm_id,
                            node_id=node_id,
                            sensor_id=sensor_id,
                            deployment_id=active_dep.id,
                            plot_id=plot_id,
                            metric=metric,
                            unit=unit,
                            depth_cm=None,
                            value=val,
                            calibrated=True,
                            quality="valid",
                            phase="PRE_PAW",
                            source="sensor",
                            observed_at=stamp,
                            received_at=stamp,
                        )
                    )

        session.add(
            m.Event(
                farm_id=farm_id,
                kind="seed.completed",
                payload={"plot_id": plot_id, "nodes": len(APP2_SENSOR_NODES)},
            )
        )
    print(f"[Seed] Hoàn tất khởi tạo Ô đất '{plot_id}' cùng {len(APP2_SENSOR_NODES)} trạm cảm biến cho '{farm_id}'.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Khởi tạo dữ liệu bản đồ và 9 trạm mẫu từ App 2.")
    parser.add_argument("--farm-id", default="DOI-CHE")
    parser.add_argument("--farm-name", default="Khu quan trắc PAW")
    parser.add_argument("--refresh", action="store_true")
    args = parser.parse_args()
    seed(farm_id=args.farm_id, farm_name=args.farm_name, refresh_timestamps=args.refresh)
