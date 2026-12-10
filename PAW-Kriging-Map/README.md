# PAW Kriging Map — Bản đồ quan trắc toàn màn hình & Nội suy Ordinary Kriging

Phiên bản hợp nhất kết hợp:
- **Khung hệ thống, quản lý trạm/lịch sử/cảnh báo thời gian thực (SSE) và giao diện điều khiển** từ **App 1 (`PAW-app-main`)**.
- **Bản đồ vệ tinh offline (`ban-do-6.mbtiles`)**, **thuật toán nội suy Ordinary Kriging (tự động chọn mô hình `spherical` / `exponential` / `gaussian` có LOOCV RMSE nhỏ nhất)** và **tương tác bấm trực tiếp vào ô đất & trạm cảm biến** từ **App 2 (`App - Copy1 - Copy`)**.
- **Giao diện chỉ toàn bản đồ (100vw × 100vh)** nền sáng gọn gàng; bấm vào vị trí bất kỳ trong ô đất hiển thị **cả 2 thông tin**:
  1. Giá trị nội suy Ordinary Kriging tại đúng điểm vừa bấm (kèm mô hình tối ưu, RMSE và tọa độ DMS).
  2. Tổng hợp toàn bộ ô đất (diện tích, trung bình / thấp nhất / cao nhất, số cảnh báo và danh sách trạm bên trong ô).

## Cài đặt và chạy nhanh trên Windows (PowerShell)

```powershell
# 1. Build giao diện React + Vite
cd frontend
npm ci
npm run build

# 2. Tạo môi trường Python và cài thư viện (gồm pykrige, scipy)
cd ..ackend
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# 3. Khởi tạo cấu hình .env, database SQLite và dữ liệu 9 trạm mẫu của bản đồ 6
.\.venv\Scripts\python.exe scripts/setup_env.py
.\.venv\Scripts\python.exe -m alembic upgrade head
.\.venv\Scripts\python.exe scripts/seed_app2_field.py

# 4. Chạy ứng dụng
..\Start-PAW.cmd
```

Sau khi chạy, mở trình duyệt tại: **http://127.0.0.1:8000/map**

> File bản đồ offline `ban-do-6.mbtiles` đã được tích hợp sẵn tại `backend/data/imagery/ban-do-6.mbtiles` và cấu hình mặc định trong `backend/.env.example`.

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

## API nội suy Ordinary Kriging mới bổ sung

* `GET /v1/farms/{farm_id}/interpolation/meta?metric=soil_moisture&depth_cm=20` — Trả mô hình variogram thắng LOOCV, bảng RMSE 3 mô hình, số trạm và thang màu GIS.
* `GET /v1/farms/{farm_id}/interpolation/raster.png?metric=soil_moisture&depth_cm=20&size=240` — Trả ảnh PNG RGBA nội suy Kriging cắt theo đa giác ô đất.
* `GET /v1/farms/{farm_id}/interpolation/value?lat=...&lng=...&metric=soil_moisture&depth_cm=20` — Trả **cả giá trị nội suy Kriging tại điểm bấm** lẫn **thông tin tổng hợp cả ô đất**.
