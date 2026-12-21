@echo off
setlocal
set "ROOT=%~dp0"

echo === [1/4] Backend Ruff Lint ===
cd /d "%ROOT%backend" || exit /b 1
".venv\Scripts\python.exe" -m ruff check app tests scripts || exit /b 1

echo === [2/4] Backend Pytest ===
".venv\Scripts\python.exe" -m pytest -v || exit /b 1

echo === [3/4] Frontend Typecheck & ESLint ===
cd /d "%ROOT%frontend" || exit /b 1
call npm run typecheck || exit /b 1
call npm run lint || exit /b 1

echo === [4/4] Frontend Vitest ===
call npm run test || exit /b 1

echo.
echo Tat ca kiem thu backend va frontend deu dat!
exit /b 0
