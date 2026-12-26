@echo off
rem Makes the 3D models the page shows, from CAD that the parts' makers publish. It says what it would download and
rem asks first. Usage: get-models [voron-24 ^| ten-color ^| ...]
cd /d "%~dp0"
set result=1
where docker >nul 2>nul || (echo This needs Docker Desktop: https://www.docker.com/products/docker-desktop & goto end)
docker info >nul 2>nul || (echo Docker isn't running. Start Docker Desktop, wait until it says that it's running, and try again. & goto end)
rem The printers' containers are in another file, which start.cmd writes
set COMPOSE_IGNORE_ORPHANS=1
docker compose build --quiet models
set result=%errorlevel%
if not %result%==0 (echo The model maker couldn't be built. The reason is above. & goto end)
docker compose run --rm models %*
set result=%errorlevel%
:end
rem Keep the window open if it was double-clicked: not when PowerShell or an open prompt ran it
echo "%PSModulePath%" | "%SystemRoot%\System32\find.exe" /i "%USERPROFILE%" >nul || echo %cmdcmdline% | "%SystemRoot%\System32\find.exe" /i "%~f0" >nul && pause
exit /b %result%
