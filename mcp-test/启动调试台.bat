@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 Node.js，请安装 Node.js 22.19 或更高版本。
  pause
  exit /b 1
)
if not defined DSH_MCP_ORIGIN set "DSH_MCP_ORIGIN=http://127.0.0.1:8790"
start "" "http://127.0.0.1:8789/"
node server.mjs
set "EXIT_CODE=%ERRORLEVEL%"
echo.
echo 调试台服务已退出，退出代码：%EXIT_CODE%
pause
exit /b %EXIT_CODE%
