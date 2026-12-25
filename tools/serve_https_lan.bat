@echo off
setlocal
python "%~dp0serve_https.py" --build --mode lan %*
set "SERVER_EXIT_CODE=%ERRORLEVEL%"
if not "%SERVER_EXIT_CODE%"=="0" (
    echo.
    echo HTTPS server exited with code %SERVER_EXIT_CODE%.
    pause
)
exit /b %SERVER_EXIT_CODE%
