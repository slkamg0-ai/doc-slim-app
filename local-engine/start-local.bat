@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

if "%DOCSLIM_TOKEN%"=="" (
    for /f "usebackq delims=" %%T in (`python -c "import secrets; print(secrets.token_urlsafe(24))"`) do set "DOCSLIM_TOKEN=%%T"
)

if "%DOCSLIM_WEB_URL%"=="" (
    set "DOCSLIM_WEB_URL=https://slkamg0-ai.github.io/doc-slim-app/"
)

echo ============================================================
echo  Doc-Slim Local Engine
echo  Local API : http://127.0.0.1:8765
echo  Token     : %DOCSLIM_TOKEN%
echo  Web App   : %DOCSLIM_WEB_URL%#token=%DOCSLIM_TOKEN%
echo ============================================================
echo.

start "" "%DOCSLIM_WEB_URL%#token=%DOCSLIM_TOKEN%"
python -m uvicorn docslim.server:app --host 127.0.0.1 --port 8765
