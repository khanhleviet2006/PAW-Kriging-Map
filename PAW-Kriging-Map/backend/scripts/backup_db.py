"""Sao lưu an toàn database SQLite (online backup, không làm gián đoạn server đang chạy).

Ví dụ:
  python scripts/backup_db.py
  python scripts/backup_db.py --keep 14 --dest backups
"""

from __future__ import annotations

import argparse
import sqlite3
import sys
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.config import Settings  # noqa: E402


def backup_sqlite(db_path: Path, dest_dir: Path, keep: int = 7) -> Path:
    if not db_path.is_file():
        raise FileNotFoundError(f"Không tìm thấy database SQLite tại: {db_path}")
    dest_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    target = dest_dir / f"{db_path.stem}-{stamp}.db"

    src = sqlite3.connect(str(db_path))
    dst = sqlite3.connect(str(target))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()

    if keep > 0:
        existing = sorted(dest_dir.glob(f"{db_path.stem}-*.db"), key=lambda p: p.stat().st_mtime, reverse=True)
        for old in existing[keep:]:
            old.unlink(missing_ok=True)
    return target


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dest", type=Path, default=ROOT / "backups")
    parser.add_argument("--keep", type=int, default=7, help="Số bản sao lưu gần nhất cần giữ lại")
    args = parser.parse_args()

    settings = Settings()
    if not settings.database_url.startswith("sqlite:///"):
        raise SystemExit("Script chỉ áp dụng cho SQLite (với PostgreSQL hãy dùng pg_dump).")

    raw_path = settings.database_url.removeprefix("sqlite:///")
    db_path = Path(raw_path) if Path(raw_path).is_absolute() else (ROOT / raw_path).resolve()
    out = backup_sqlite(db_path, args.dest, keep=args.keep)
    print(f"[Backup] Đã sao lưu SQLite an toàn tại: {out}")


if __name__ == "__main__":
    main()
