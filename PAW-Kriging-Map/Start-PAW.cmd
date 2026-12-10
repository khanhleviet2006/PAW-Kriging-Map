@echo off
setlocal
cd /d "%~dp0backend" || exit /b 1
if not exist ".venv\Scripts\python.exe" goto setup
if not exist "..\frontend\dist\index.html" goto setup
if not exist ".env" (
  ".venv\Scripts\python.exe" scripts\setup_env.py
)
".venv\Scripts\python.exe" -m alembic upgrade head
".venv\Scripts\python.exe" scripts\seed_app2_field.py --refresh
if not defined PAW_BIND_HOST set "PAW_BIND_HOST=127.0.0.1"
echo PAW Kriging Map: http://127.0.0.1:8000/map
".venv\Scripts\python.exe" run.py
exit /b %errorlevel%
:setup
echo Vui long cai dat moi truong theo huong dan trong README.md truoc khi chay.
pause
exit /b 1
