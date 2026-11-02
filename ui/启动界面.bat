@echo off
cd /d "%~dp0"
title 星际牛仔 1-BIT 滤镜
echo.
echo   星际牛仔 1-BIT 滤镜 · 操作界面
echo   ----------------------------------
echo   浏览器会自动打开，关掉本窗口即退出。
echo.
where python >nul 2>nul
if errorlevel 1 (
  echo   [!] 没找到 python，请先安装 Python 3.8+ 并加入 PATH。
  echo.
  pause
  exit /b 1
)
python server.py
if errorlevel 1 (
  echo.
  echo   [!] 启动失败。多半是缺依赖，执行：
  echo       pip install pillow numpy opencv-python-headless
  echo.
  pause
)
