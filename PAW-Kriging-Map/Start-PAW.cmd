@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0backend" || exit /b 1
if not exist ".venv\Scripts\python.exe" goto setup
if not exist "..\frontend\dist\index.html" goto setup

set "SIMULATE=0"
set "SIM_PERIOD=5"
set "SIM_SCENARIO=NORMAL"

:parse_args
if "%~1"=="" goto after_args
if /i "%~1"=="--simulate" set "SIMULATE=1"
if /i "%~1"=="--sim" set "SIMULATE=1"
if /i "%~1"=="--period" (
  set "SIM_PERIOD=%~2"
  shift
)
if /i "%~1"=="--scenario" (
  set "SIM_SCENARIO=%~2"
  shift
)
shift
goto parse_args

:after_args
if not exist ".env" (
  ".venv\Scripts\python.exe" scripts\setup_env.py
)
".venv\Scripts\python.exe" -m alembic upgrade head
".venv\Scripts\python.exe" scripts\seed_app2_field.py --refresh
if not defined PAW_BIND_HOST set "PAW_BIND_HOST=127.0.0.1"
echo PAW Kriging Map: http://127.0.0.1:8000/map
if "%SIMULATE%"=="1" (
  echo Khoi dong bo mo phong DOI-CHE ^(chu ky %SIM_PERIOD%s, kich ban %SIM_SCENARIO%^)...
  start "PAW DOI-CHE Simulator" ".venv\Scripts\python.exe" scripts\simulate_doiche.py --period %SIM_PERIOD% --scenario %SIM_SCENARIO%
)
".venv\Scripts\python.exe" run.py
exit /b %errorlevel%

:setup
echo Vui long cai dat moi truong theo huong dan trong README.md truoc khi chay.
pause
exit /b 1
