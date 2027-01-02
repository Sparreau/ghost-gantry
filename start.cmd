@echo off
rem Starts Ghost Gantry and opens its page. All it needs is Docker Desktop. See README.md.
cd /d "%~dp0"
set result=1
rem One container for each printer: a folder in printers\ with a host.toml. start.sh writes the same list
if not exist local mkdir local
(
  echo # Written by start.cmd: see compose.yaml
  echo services:
  for /d %%p in (printers\*) do if exist "%%p\host.toml" call :printer "%%~nxp" service
  echo volumes:
  for /d %%p in (printers\*) do if exist "%%p\host.toml" call :printer "%%~nxp" volumes
) > local\printers.yaml
if "%~1"=="--list" exit /b 0
where docker >nul 2>nul || (echo This needs Docker Desktop: https://www.docker.com/products/docker-desktop & goto end)
docker info >nul 2>nul || (echo Docker isn't running. Start Docker Desktop, wait until it says that it's running, and try again. & goto end)
echo Starting Ghost Gantry. The first time it builds everything, which takes a while.
rem Without this, Docker calls an image new each time, and starts the printers again: that ends a print
set BUILDX_NO_DEFAULT_ATTESTATIONS=1
docker compose -f compose.yaml -f local/printers.yaml up -d --build --wait --remove-orphans
set result=%errorlevel%
if not %result%==0 (echo It didn't start. The reason is above. & goto end)
echo Ghost Gantry is running: http://127.0.0.1:28000
echo To stop it: stop.cmd
start "" http://127.0.0.1:28000
:end
rem Keep the window open if it was double-clicked: not when PowerShell or an open prompt ran it
echo "%PSModulePath%" | "%SystemRoot%\System32\find.exe" /i "%USERPROFILE%" >nul || echo %cmdcmdline% | "%SystemRoot%\System32\find.exe" /i "%~f0" >nul && pause
exit /b %result%

:printer
if exist printers\leave-out.txt for /f "usebackq" %%l in ("printers\leave-out.txt") do if "%%l"=="%~1" exit /b 0
if %2==volumes (echo   "%~1":& echo   "%~1-state":& exit /b 0)
echo   "%~1":
echo     extends: { file: compose.yaml, service: printer }
echo     profiles: !reset []
echo     hostname: SIM-%~1
echo     environment: { DW_PRINTER: "%~1" }
echo     volumes: ["%~1:/home/dw/printer_data", "%~1-state:/data"]
exit /b 0
