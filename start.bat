@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist "models\Hy-MT3-1.8B-Q4_K_M.gguf" goto :need_setup
if not exist "models\qwen3-asr-0.6b\encoder.int8.onnx" goto :need_setup
goto :run_app

:need_setup
echo [IMTtrans] 检测到缺少离线模型，正在下载离线模型与推理引擎...
call npm run setup
if errorlevel 1 (
  echo [错误] 模型下载失败，请检查网络后重试。
  pause
  exit /b 1
)

:run_app
echo [IMTtrans] 正在启动本地 CPU 实时会议翻译引擎...
start "" cmd /c "timeout /t 4 /nobreak >nul && start http://localhost:3456/control"
node src/server.mjs
pause
