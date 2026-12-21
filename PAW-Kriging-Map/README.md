# PAW Kriging Map — Bản đồ quan trắc toàn màn hình & Nội suy Ordinary Kriging

Phiên bản hợp nhất kết hợp:
- **Khung hệ thống, quản lý trạm/lịch sử/cảnh báo thời gian thực (SSE) và giao diện điều khiển** từ **App 1 (`PAW-app-main`)**.
- **Bản đồ vệ tinh offline (`ban-do-6.mbtiles`)**, **thuật toán nội suy Ordinary Kriging (tự động chọn mô hình `spherical` / `exponential` / `gaussian` có LOOCV RMSE nhỏ nhất)** và **tương tác bấm trực tiếp vào ô đất & trạm cảm biến** từ **App 2 (`App - Copy1 - Copy`)**.
- **Giao diện chỉ toàn bản đồ (100vw × 100vh)** nền sáng gọn gàng; bấm vào vị trí bất kỳ trong ô đất hiển thị **cả 2 thông tin**:
  1. Giá trị nội suy Ordinary Kriging tại đúng điểm vừa bấm (kèm mô hình tối ưu, RMSE và tọa độ DMS).
  2. Tổng hợp toàn bộ ô đất (diện tích, trung bình / thấp nhất / cao nhất, số cảnh báo và danh sách trạm bên trong ô).

## Cài đặt và chạy nhanh trên Windows (PowerShell)

Mọi lệnh bên dưới chạy từ thư mục `PAW-Kriging-Map` (chứa `Start-PAW.cmd`, `backend/`, `frontend/`):

```powershell
# 1. Build giao diện React + Vite
cd frontend
npm ci
npm run build

# 2. Tạo môi trường Python trong backend\.venv và cài thư viện (gồm pykrige, scipy)
cd ..\backend
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
# Nếu muốn chạy kiểm thử/lint, cài bản dev thay cho requirements.txt:
# .\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt

# 3. Khởi tạo cấu hình .env, database SQLite và dữ liệu 9 trạm mẫu của bản đồ 6
.\.venv\Scripts\python.exe scripts\setup_env.py
.\.venv\Scripts\python.exe -m alembic upgrade head
.\.venv\Scripts\python.exe scripts\seed_app2_field.py

# 4. Chạy ứng dụng
..\Start-PAW.cmd
```

Sau khi chạy, mở trình duyệt tại: **http://127.0.0.1:8000/map**

> **Bản đồ offline:** File `backend/data/imagery/ban-do-6.mbtiles` (~7.8 MB) đã được cấu hình mặc định trong `backend/.env.example` và được ngoại lệ trong `.gitignore` để không bị mất khi clone repo.

## Mô phỏng dữ liệu thời gian thực

### 1. Mô phỏng trực tiếp trên 9 trạm của bản đồ `DOI-CHE` (khuyên dùng để demo Kriging & SSE)

Chạy ứng dụng kèm bộ mô phỏng chỉ với một lệnh:

```powershell
.\Start-PAW.cmd --simulate
# Tùy chọn kịch bản và chu kỳ (giây):
.\Start-PAW.cmd --simulate --period 3 --scenario DROUGHT_GRADIENT
```

Hoặc chạy tay trong terminal riêng khi server đang mở:

```powershell
cd backend
.\.venv\Scripts\python.exe scripts\simulate_doiche.py --period 5 --scenario NORMAL
```

Các kịch bản hỗ trợ: `NORMAL`, `DROUGHT_GRADIENT`, `LOW_SOIL_MOISTURE`, `HIGH_AIR_TEMPERATURE`, `SENSOR_OFFLINE`.

### 2. Bộ mô phỏng độc lập 12 node (`scripts/simulate.py`)

Dành cho kiểm thử farm `simulation` riêng biệt (12 ô `A-01`…`C-04`, không ảnh hưởng tới `DOI-CHE`):

```powershell
cd backend
.\.venv\Scripts\python.exe scripts\simulate.py seed
.\.venv\Scripts\python.exe scripts\simulate.py run --period 5 --scenario LOW_SOIL_MOISTURE
```

## Chạy chế độ phát triển (Frontend + Backend song song)

* **Terminal 1 (Backend FastAPI trên cổng 8000):**
  ```powershell
  cd backend
  .\.venv\Scripts\python.exe -m uvicorn app.asgi:app --host 127.0.0.1 --port 8000 --reload
  ```
* **Terminal 2 (Frontend Vite trên cổng 5173):**
  ```powershell
  cd frontend
  $env:VITE_PAW_API_URL="http://127.0.0.1:8000"
  npm run dev
  ```

## Chạy toàn bộ kiểm thử & lint (1 lệnh)

```powershell
.\Run-Tests.cmd
```

Lệnh này chạy lần lượt `ruff check`, `pytest`, `npm run typecheck`, `npm run lint` và `npm run test`.

## Lưu ý cấu hình & triển khai

- **`PAW_OFFLINE_AFTER_SECONDS`:** Mặc định là `86400` (24 giờ) để dữ liệu seed tĩnh không bị đánh dấu offline. Khi chạy với cảm biến thật hoặc demo kịch bản `SENSOR_OFFLINE`, giảm xuống `120`–`1800` trong `backend/.env`.
- **Giám sát nền (`PAW_MONITOR_ENABLED=true`):** Tự động chạy `app.monitor` bên trong FastAPI `lifespan` mỗi `PAW_MONITOR_INTERVAL_SECONDS` giây (mặc định 15s), không cần mở thêm tiến trình riêng.
- **Triển khai LAN / Production & PostgreSQL:**
  - Khi truy cập từ máy khác trong LAN (ngoài `127.0.0.1`), giao diện tự hiện hộp thoại nhập **Farm ID + Bearer Token** (lưu trong `sessionStorage`).
  - Để dùng PostgreSQL: đặt `PAW_DATABASE_URL=postgresql+psycopg://paw:<PAW_POSTGRES_PASSWORD>@127.0.0.1:5432/paw` trong `backend/.env` rồi chạy `alembic upgrade head`.
- **Sao lưu SQLite tự động:**
  ```powershell
  cd backend
  .\.venv\Scripts\python.exe scripts\backup_db.py --dest backups --keep 7
  ```
  Có thể gắn lệnh trên vào Windows Task Scheduler (hàng ngày lúc 02:00) — script dùng `sqlite3.backup()` nên an toàn ngay cả khi server đang chạy.
- **Tài liệu lịch sử:** Các tệp trong `backend/docs/` và `frontend/docs/` (gồm báo cáo `T0`–`T8B` nhắc Google Maps ở phiên bản cũ) được lưu làm tài liệu lịch sử; bản hiện hành chỉ sử dụng bản đồ vệ tinh offline MapLibre + API nội suy backend.

## API nội suy Ordinary Kriging & Xuất dữ liệu

* `GET /v1/farms/{farm_id}/interpolation/meta?metric=soil_moisture&depth_cm=20` — Trả mô hình variogram thắng LOOCV, bảng RMSE 3 mô hình, số trạm và thang màu GIS.
* `GET /v1/farms/{farm_id}/interpolation/raster.png?metric=soil_moisture&depth_cm=20&size=240` — Trả ảnh PNG RGBA nội suy Kriging cắt theo đa giác ô đất.
* `GET /v1/farms/{farm_id}/interpolation/value?lat=...&lng=...&metric=soil_moisture&depth_cm=20` — Trả **cả giá trị nội suy Kriging tại điểm bấm** lẫn **thông tin tổng hợp cả ô đất**.
* `GET /v1/farms/{farm_id}/measurements/export?format=csv|geojson` — Xuất lịch sử đo ra file CSV (UTF-8 BOM) hoặc GeoJSON (cũng có sẵn nút tải ngay trong ngăn kéo **Lịch sử** trên giao diện).
