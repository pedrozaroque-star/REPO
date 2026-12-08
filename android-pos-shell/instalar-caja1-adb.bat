@echo off
chcp 65001 >nul
setlocal
set "ADB=%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"
set "APK=%~dp0dist\GavilanPOS-KDS-Guardian-v1.3.7.apk"

echo ====================================================================
echo   TACOS GAVILAN — INSTALADOR POS / KDS / GUARDIAN v1.3.7 (ANDROID 14)
echo ====================================================================
echo.
if not exist "%ADB%" (
    echo [ERROR] No se encontro adb.exe en %ADB%
    pause
    exit /b 1
)
if not exist "%APK%" (
    echo [ERROR] No se encontro el APK compilado en %APK%
    pause
    exit /b 1
)

echo 1. Buscando tableta conectada por USB o ADB Red...
"%ADB%" devices -l
echo.
set /p DO_INSTALL="Instalar GavilanPOS-KDS-Guardian-v1.3.7.apk en la tableta conectada? (S/N): "
if /I not "%DO_INSTALL%"=="S" goto :EOF

echo.
echo 2. Instalando APK (Caja POS + KDS Cocina + Drive-Thru 2-KDS + CFD + Kiosco + Guardian)...
"%ADB%" install -r -t "%APK%"
if errorlevel 1 (
    echo [ERROR] Fallo la instalacion. Verifica Depuracion USB / ADB en Android 14.
    pause
    exit /b 1
)

echo.
echo 3. [OPCIONAL] Activar Gavilan Guardian (Device Owner Kiosco)?
echo    NOTA: Android 14 exige NO tener cuenta de Google iniciada para activar Device Owner.
set /p DO_KIOSK="Activar Device Owner ahora? (S/N): "
if /I "%DO_KIOSK%"=="S" (
    "%ADB%" shell dpm set-device-owner com.tacosgavilan.pos/.GavilanDeviceAdminReceiver
)

echo.
echo 4. Abriendo Tacos Gavilan POS / KDS / Guardian en la tableta...
"%ADB%" shell am start -n com.tacosgavilan.pos/.MainActivity --es open_mode SELECTOR
echo.
echo [LISTO] Gavilan POS / KDS / Guardian v1.3.7 instalada y ejecutandose.
pause
