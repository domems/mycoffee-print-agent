@echo off
cd /d %~dp0
npx mycoffee-agent run --config config.json
pause
