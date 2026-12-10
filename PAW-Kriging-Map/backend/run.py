"""Điểm khởi chạy an toàn cho Windows (ép dùng WindowsProactorEventLoopPolicy, tránh giới hạn 512 FD của select())."""

from __future__ import annotations

import asyncio
import os
import sys

import uvicorn


def main() -> None:
    if sys.platform == "win32":
        asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

    host = os.environ.get("PAW_BIND_HOST", "127.0.0.1")
    port = int(os.environ.get("PAW_PORT", "8000"))
    limit_concurrency = int(os.environ.get("PAW_LIMIT_CONCURRENCY", "200"))
    timeout_keep_alive = int(os.environ.get("PAW_TIMEOUT_KEEP_ALIVE", "5"))

    uvicorn.run(
        "app.asgi:app",
        host=host,
        port=port,
        loop="asyncio",
        proxy_headers=False,
        limit_concurrency=limit_concurrency,
        timeout_keep_alive=timeout_keep_alive,
    )


if __name__ == "__main__":
    main()
