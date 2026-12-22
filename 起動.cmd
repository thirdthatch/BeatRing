@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0" || goto failed

for %%P in ("py -3" "python" "python3") do (
    %%~P -c "import sys; sys.exit(sys.version_info < (3, 7))" >nul 2>&1
    if not errorlevel 1 (
        %%~P launcher.py
        if errorlevel 1 goto failed
        exit /b 0
    )
)

echo Python 3.7+ was not found. Opening BeatRing in file mode.
start "" "index.html"
if errorlevel 1 goto failed
exit /b 0

:failed
echo BeatRing could not start. Check the error above.
pause
exit /b 1
