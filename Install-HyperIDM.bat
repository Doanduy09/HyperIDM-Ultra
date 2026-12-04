@echo off
title Duytai 64-Bit Installer
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-HyperIDM.ps1"
if errorlevel 1 (
    echo.
    echo [ERROR] Duytai 64-Bit installation failed!
    pause
    exit /b 1
)
echo.
echo [DONE] Duytai 64-Bit has been installed!
start "" "%LOCALAPPDATA%\Programs\Duytai\Duytai.exe"
