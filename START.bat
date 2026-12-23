@echo off
cd /d "%~dp0"
if not exist node_modules call npm install
start "" http://localhost:3000/admin
start "" http://localhost:3000/
node server.js
pause
