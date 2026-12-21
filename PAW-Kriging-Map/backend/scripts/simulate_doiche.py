"""Mô phỏng dữ liệu thời gian thực cho 9 trạm cảm biến của trang trại DOI-CHE (bản đồ ban-do-6.mbtiles).

Chạy khi backend đang mở (mặc định http://127.0.0.1:8000):
  python scripts/simulate_doiche.py --period 5 --scenario NORMAL
  python scripts/simulate_doiche.py --period 3 --scenario DROUGHT_GRADIENT --cycles 10
"""

from __future__ import annotations

import argparse
import json
import math
import random
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx
from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]

BASELINES_SOIL: dict[str, float] = {
    "NODE-01": 52.0,
    "NODE-02": 48.0,
    "NODE-03": 55.0,
    "NODE-04": 65.0,
    "NODE-06": 58.0,
    "NODE-07": 60.0,
    "NODE-08": 50.0,
    "NODE-09": 45.0,
}

SCENARIOS = (
    "NORMAL",
    "DROUGHT_GRADIENT",
    "LOW_SOIL_MOISTURE",
    "HIGH_AIR_TEMPERATURE",
    "SENSOR_OFFLINE",
)


def wait_for_server(client: httpx.Client, wait_seconds: float) -> None:
    deadline = time.monotonic() + max(wait_seconds, 1.0)
    while True:
        try:
            res = client.get("/health")
            if res.status_code == 200:
                return
        except httpx.HTTPError:
            pass
        if time.monotonic() >= deadline:
            raise RuntimeError("Không kết nối được backend PAW (timeout chờ /health).")
        time.sleep(0.5)


def ensure_gateway_credentials(
    client: httpx.Client,
    farm_id: str,
    credentials_path: Path,
) -> dict[str, str]:
    if credentials_path.exists():
        saved = json.loads(credentials_path.read_text(encoding="utf-8"))
        if saved.get("farm_id") == farm_id and saved.get("gateway") and saved.get("viewer"):
            check = client.get(
                f"/v1/farms/{farm_id}/map",
                headers={"Authorization": f"Bearer {saved['viewer']}"},
            )
            if check.status_code == 200:
                return saved

    admin = dotenv_values(ROOT / ".env").get("PAW_ADMIN_TOKEN")
    if not admin:
        raise RuntimeError("Thiếu PAW_ADMIN_TOKEN trong backend/.env. Chạy scripts/setup_env.py trước.")

    headers = {"Authorization": f"Bearer {admin}"}
    keys: dict[str, str] = {"farm_id": farm_id}
    for role in ("viewer", "gateway"):
        res = client.post(f"/v1/farms/{farm_id}/keys", json={"role": role}, headers=headers)
        if res.is_error:
            detail = res.json().get("detail") if res.headers.get("content-type", "").startswith("application/json") else res.text
            raise RuntimeError(f"Không cấp được key {role} cho '{farm_id}': HTTP {res.status_code}: {detail}")
        keys[role] = res.json()["token"]

    credentials_path.write_text(json.dumps(keys, indent=2), encoding="utf-8")
    try:
        credentials_path.chmod(0o600)
    except OSError:
        pass
    return keys


def compute_reading_value(
    node_id: str,
    metric: str,
    cycle: int,
    node_index: int,
    rng: random.Random,
    scenario: str,
    target_node: str,
) -> float:
    wave = math.sin(cycle / 4.0 + node_index * 0.7)
    jitter = rng.uniform(-0.8, 0.8)

    if metric == "soil_moisture":
        base = BASELINES_SOIL.get(node_id, 54.0)
        val = base + wave * 3.5 + jitter
        if scenario == "DROUGHT_GRADIENT":
            # Tạo độ dốc khô dần về phía Đông-Nam để thấy rõ biến thiên Kriging & cảnh báo
            drop = min(22.0, cycle * 1.6) if node_id in ("NODE-08", "NODE-09", "NODE-02") else wave * 2.5
            val = base - drop + jitter
        elif scenario == "LOW_SOIL_MOISTURE" and node_id == target_node:
            val = 31.0 + jitter
        return round(max(12.0, min(88.0, val)), 1)

    if metric == "air_temperature":
        val = 28.5 + wave * 1.4 + jitter * 0.4
        if scenario == "HIGH_AIR_TEMPERATURE":
            val = 35.8 + abs(jitter)
        return round(max(12.0, min(46.0, val)), 1)

    if metric == "air_humidity":
        val = 74.0 - wave * 3.0 + jitter
        return round(max(30.0, min(96.0, val)), 1)

    if metric == "soil_ph":
        val = 6.3 + wave * 0.2 + jitter * 0.05
        return round(max(4.5, min(8.2, val)), 2)

    return round(50.0 + wave * 2.0, 1)


def run_simulation(
    base_url: str = "http://127.0.0.1:8000",
    farm_id: str = "DOI-CHE",
    period: float = 5.0,
    cycles: int = 0,
    seed: int = 42,
    scenario: str = "NORMAL",
    target_node: str = "NODE-09",
    credentials_path: Path = ROOT / ".doiche-sim.secrets.json",
    wait_seconds: float = 20.0,
) -> None:
    if period < 1:
        raise ValueError("period phải >= 1 giây")

    rng = random.Random(seed)
    client = httpx.Client(base_url=base_url, timeout=15)
    try:
        wait_for_server(client, wait_seconds)
        creds = ensure_gateway_credentials(client, farm_id, credentials_path)
        viewer_headers = {"Authorization": f"Bearer {creds['viewer']}"}
        gateway_headers = {"Authorization": f"Bearer {creds['gateway']}"}

        cycle = 0
        print(
            f"[DOI-CHE Sim] Bắt đầu mô phỏng '{farm_id}' (chu kỳ {period}s, kịch bản={scenario}). Nhấn Ctrl+C để dừng."
        )
        while cycles == 0 or cycle < cycles:
            snap_res = client.get(f"/v1/farms/{farm_id}/map", headers=viewer_headers)
            snap_res.raise_for_status()
            snap = snap_res.json()
            source = snap["farm"]["source"]

            sensors_by_node: dict[str, list[dict]] = {}
            for s in snap.get("sensors", []):
                sensors_by_node.setdefault(s["node_id"], []).append(s)

            sent_nodes = 0
            stamp = datetime.now(UTC).isoformat()
            for idx, node in enumerate(snap.get("nodes", [])):
                dep = node.get("deployment")
                pos = node.get("position")
                if not dep or not pos:
                    continue
                if scenario == "SENSOR_OFFLINE" and node["id"] == target_node:
                    continue

                node_sensors = sensors_by_node.get(node["id"], [])
                readings = []
                for sensor in node_sensors:
                    val = compute_reading_value(
                        node_id=node["id"],
                        metric=sensor["metric"],
                        cycle=cycle,
                        node_index=idx,
                        rng=rng,
                        scenario=scenario,
                        target_node=target_node,
                    )
                    readings.append(
                        {
                            "sensor_id": sensor["id"],
                            "value": val,
                            "observed_at": stamp,
                            "deployment_id": dep["id"],
                        }
                    )
                if not readings:
                    continue

                payload = {
                    "event_id": str(uuid4()),
                    "node_id": node["id"],
                    "source": source,
                    "node_observed_at": stamp,
                    "position": {
                        "latitude": pos["latitude"],
                        "longitude": pos["longitude"],
                        "accuracy_m": 2.5,
                        "observed_at": stamp,
                    },
                    "readings": readings,
                }
                res = client.post("/v1/gateway/ingest", json=payload, headers=gateway_headers)
                res.raise_for_status()
                sent_nodes += 1

            cycle += 1
            print(
                f"[DOI-CHE Sim] Chu kỳ {cycle} · đã gửi {sent_nodes} trạm · kịch bản={scenario} · {stamp}"
            )
            if cycles == 0 or cycle < cycles:
                time.sleep(period)
    except KeyboardInterrupt:
        print("[DOI-CHE Sim] Đã dừng mô phỏng.")
    finally:
        client.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--farm-id", default="DOI-CHE")
    parser.add_argument("--period", type=float, default=5.0, help="Số giây giữa mỗi chu kỳ gửi")
    parser.add_argument("--cycles", type=int, default=0, help="0 = chạy liên tục tới khi Ctrl+C")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--scenario", choices=SCENARIOS, default="NORMAL")
    parser.add_argument("--node", default="NODE-09", help="Trạm đích cho kịch bản cảnh báo/offline")
    parser.add_argument("--credentials", type=Path, default=ROOT / ".doiche-sim.secrets.json")
    parser.add_argument("--wait-seconds", type=float, default=20.0)
    args = parser.parse_args()

    try:
        run_simulation(
            base_url=args.base_url,
            farm_id=args.farm_id,
            period=args.period,
            cycles=args.cycles,
            seed=args.seed,
            scenario=args.scenario,
            target_node=args.node,
            credentials_path=args.credentials,
            wait_seconds=args.wait_seconds,
        )
    except (RuntimeError, ValueError, OSError, httpx.HTTPError) as err:
        print(f"[DOI-CHE Sim] Lỗi: {err}", file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
