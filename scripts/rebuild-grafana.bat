@echo off
setlocal
REM Build the plugin and run it in the local Grafana under TEMP\grafana_*\grafana-*
REM (unpacked from the Windows zip at grafana.com/grafana/download). Provisions the
REM CANsub data source and dashboard from provisioning\ with CANSUB_URL as the device
REM (default: the simulator at https://localhost:5000).

for %%I in ("%~dp0..") do set "ROOT=%%~fI\"
set "PLUGIN_ID=csselectronics-cansub-datasource"
if "%CANSUB_URL%"=="" set "CANSUB_URL=https://localhost:5000"

for /d %%G in ("%ROOT%TEMP\grafana_*") do for /d %%H in ("%%G\grafana-*") do set "GRAFANA=%%H"
if not defined GRAFANA (
    echo ERROR: no Grafana found under %ROOT%TEMP\grafana_*\grafana-*
    exit /b 1
)

echo === Stopping Grafana ===
taskkill /IM grafana-server.exe /F >nul 2>&1
taskkill /IM grafana.exe /F >nul 2>&1

echo === Building plugin ===
cd /d "%ROOT%"
call npm run build
if errorlevel 1 (
    echo BUILD FAILED
    exit /b 1
)

echo === Deploying to %GRAFANA% ===
set "DEST=%GRAFANA%\data\plugins\%PLUGIN_ID%"
if exist "%DEST%" rmdir /s /q "%DEST%"
xcopy /s /y /q /i dist "%DEST%" >nul
REM A new version per deploy, so browsers load the new build instead of a cached one
node scripts\stamp-dev-version.mjs "%DEST%\plugin.json"
(
    echo [plugins]
    echo allow_loading_unsigned_plugins = %PLUGIN_ID%
) > "%GRAFANA%\conf\custom.ini"

set "PROV=%GRAFANA%\conf\provisioning"
copy /y provisioning\datasources\datasources.yml "%PROV%\datasources\cansub.yml" >nul
if not exist "%PROV%\dashboards\cansub" mkdir "%PROV%\dashboards\cansub"
copy /y provisioning\dashboards\*.json "%PROV%\dashboards\cansub\" >nul
copy /y dist\dashboards\*.json "%PROV%\dashboards\cansub\" >nul
(
    echo apiVersion: 1
    echo providers:
    echo   - name: CANsub
    echo     type: file
    echo     options:
    echo       path: "%PROV:\=/%/dashboards/cansub"
) > "%PROV%\dashboards\cansub.yml"

echo === Starting Grafana (CANSUB_URL=%CANSUB_URL%) ===
cd /d "%GRAFANA%"
start "Grafana" bin\grafana.exe server
echo Grafana: http://localhost:3000 (admin / admin)
