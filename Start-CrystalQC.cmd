@echo off
setlocal
if exist "%~dp0CrystalQC.exe" (
    start "" "%~dp0CrystalQC.exe"
    exit /b 0
)
if exist "%~dp0dist\CrystalQC-0.6.2-win-x64\CrystalQC.exe" (
    start "" "%~dp0dist\CrystalQC-0.6.2-win-x64\CrystalQC.exe"
    exit /b 0
)
if exist "%~dp0dist\CrystalQC-0.6.2-win-arm64\CrystalQC.exe" (
    start "" "%~dp0dist\CrystalQC-0.6.2-win-arm64\CrystalQC.exe"
    exit /b 0
)
if exist "%~dp0node_modules\electron\dist\electron.exe" (
    start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
    exit /b 0
)
echo CrystalQC could not find its portable executable or local Electron runtime.
pause
exit /b 1
