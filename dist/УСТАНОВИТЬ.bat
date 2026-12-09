@echo off
chcp 65001 >nul
cd /d "%~dp0"
setlocal EnableExtensions EnableDelayedExpansion

echo ============================================
echo  Talker Voice - установка плагина
echo  (голосовой ввод и расшифровка для DeepSeek Harness)
echo ============================================
echo.

rem Куда ставим: постоянная папка пользователя, не папка архива.
set "SRC=%~dp0plugin"
set "DEST=%LOCALAPPDATA%\TalkerVoice\plugin"

set "CHECK=0"
if /i "%~1"=="--check" set "CHECK=1"

rem ---------- 1. исходники на месте? ----------
if not exist "%SRC%\package.json" (
  echo [ОШИБКА] рядом со скриптом нет папки plugin.
  echo Распакуйте архив целиком, не переставляя папки.
  goto :fail
)
if not exist "%SRC%\models\GigaAM-v4-onnx\rnnt_dynamic_stream_step_int8.onnx" (
  echo [ОШИБКА] не найдена модель: %SRC%\models\GigaAM-v4-onnx
  echo Распакуйте архив целиком, не переставляя папки.
  goto :fail
)

rem ---------- 2. Python 3.11+ ----------
set "PY="
for %%P in (
  "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
  "C:\Program Files\Python313\python.exe"
  "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
  "C:\Program Files\Python312\python.exe"
  "C:\Program Files\Python311\python.exe"
) do (
  if not defined PY if exist %%P set "PY=%%~P"
)
if not defined PY (
  where py >nul 2>nul
  if not errorlevel 1 (
    for /f "delims=" %%i in ('py -3 -c "import sys;print(sys.executable)" 2^>nul') do if not defined PY set "PY=%%i"
  )
)
if not defined PY (
  where python >nul 2>nul
  if not errorlevel 1 (
    for /f "delims=" %%i in ('python -c "import sys;print(sys.executable)" 2^>nul') do if not defined PY set "PY=%%i"
  )
)
if not defined PY (
  echo [ОШИБКА] Python не найден.
  echo Поставьте Python 3.13 x64: https://www.python.org/downloads/windows/
  echo При установке отметьте "Add python.exe to PATH".
  goto :fail
)
"%PY%" -c "import sys; sys.exit(0 if sys.version_info>=(3,11) else 1)"
if errorlevel 1 (
  echo [ОШИБКА] нужен Python 3.11 или новее.
  goto :fail
)

echo Python: %PY%
echo Папка установки: %DEST%
echo.

if "%CHECK%"=="1" (
  echo Проверка пройдена. Для установки запустите УСТАНОВИТЬ.bat без ключа.
  exit /b 0
)

rem ---------- 3. копируем в постоянную папку ----------
rem venv, кэш и расшифровки не копируем: они создаются на месте.
if not exist "%DEST%" (
  echo Ставлю файлы в %DEST% ...
  robocopy "%SRC%" "%DEST%" /E /XD venv cache transcripts .git /NFL /NDL /NJH /NJS /NP >nul
  if %ERRORLEVEL% GEQ 8 (
    echo [ОШИБКА] не удалось скопировать файлы.
    goto :fail
  )
) else (
  echo Обновляю файлы в %DEST% ...
  robocopy "%SRC%" "%DEST%" /E /XD venv cache transcripts .git /NFL /NDL /NJH /NJS /NP >nul
  if %ERRORLEVEL% GEQ 8 (
    echo [ОШИБКА] не удалось обновить файлы.
    goto :fail
  )
)

rem ---------- 4. ffmpeg ----------
if exist "%DEST%\tools\ffmpeg.exe" (
  echo ffmpeg: в комплекте
) else (
  where ffmpeg >nul 2>nul
  if errorlevel 1 (
    echo [ВНИМАНИЕ] ffmpeg не найден ни в папке tools, ни в PATH.
    echo Расшифровка файлов и ссылок работать не будет, диктовка будет.
  ) else (
    echo ffmpeg: взят из PATH
  )
)

rem ---------- 5. отдельное окружение ----------
if not exist "%DEST%\venv\Scripts\python.exe" (
  echo Создаю окружение %DEST%\venv ...
  "%PY%" -m venv "%DEST%\venv"
  if errorlevel 1 goto :fail
) else (
  echo Окружение уже есть
)

rem ---------- 6. пакеты ----------
echo.
echo Ставлю пакеты (нужен интернет, ~40 МБ)...
"%DEST%\venv\Scripts\python.exe" -m pip install --disable-pip-version-check --no-input -r "%DEST%\server\requirements.txt"
if errorlevel 1 (
  echo.
  echo [ОШИБКА] не удалось поставить пакеты. Проверьте интернет и антивирус.
  goto :fail
)

rem ---------- 7. самопроверка ----------
"%DEST%\venv\Scripts\python.exe" -c "import numpy, onnxruntime, sentencepiece, sounddevice, fastapi, uvicorn; print('пакеты: ок')"
if errorlevel 1 goto :fail

echo.
echo ============================================
echo  Готово. Дальше:
echo   1^) Откройте DeepSeek Harness
echo   2^) Plugins -^> Add plugin -^> выберите папку:
echo      %DEST%
echo   3^) Обновите страницу ^(Ctrl+R^)
echo   4^) В строке инструментов поля ввода появятся микрофон и кассета
echo.
echo  Папку %DEST% не удаляйте и не перемещайте:
echo  Harness подключает её ссылкой из профиля.
echo ============================================
echo.
if exist "%~dp0УСТАНОВКА.html" start "" "%~dp0УСТАНОВКА.html"
pause
exit /b 0

:fail
echo.
echo УСТАНОВКА НЕ ЗАВЕРШЕНА - см. сообщение выше.
echo.
pause
exit /b 1
