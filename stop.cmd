@echo off
rem Stops what start.cmd started, and nothing else. G-code files and quick looks are kept.
cd /d "%~dp0"
set result=1
where docker >nul 2>nul || (echo This needs Docker Desktop: https://www.docker.com/products/docker-desktop & goto end)
docker info >nul 2>nul || (echo Docker isn't running. Start Docker Desktop, wait until it says that it's running, and try again. & goto end)
rem The printers aren't in compose.yaml, so to Docker they're orphans
docker compose down --remove-orphans
set result=%errorlevel%
:end
rem Keep the window open if it was double-clicked: not when PowerShell or an open prompt ran it
echo "%PSModulePath%" | "%SystemRoot%\System32\find.exe" /i "%USERPROFILE%" >nul || echo %cmdcmdline% | "%SystemRoot%\System32\find.exe" /i "%~f0" >nul && pause
exit /b %result%
