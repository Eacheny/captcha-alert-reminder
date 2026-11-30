@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting captcha-alert service...
start "" /min "F:\wxzs\runtime\node\node.exe" "F:\wxzs\scripts\captcha-alert\server.mjs"
timeout /t 3 >nul
start "" "http://127.0.0.1:8894/"
echo Opened http://127.0.0.1:8894/ in browser.
echo To stop: close the "captcha-alert" node process in Task Manager, or just switch OFF in the page.
exit /b 0
