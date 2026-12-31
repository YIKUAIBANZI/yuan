@echo off
chcp 65001 >nul
if not exist "%~dp0yuan.zip" (
  echo 先把整个压缩包解压出来，再双击里面的「安装.cmd」。
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
pause
