@echo off
rem Runs the motion service on this PC: ARDY and its text encoder on CUDA.
rem usage: run_windows.bat PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options, e.g. --text-idle-s 20]
rem MODELS_DIR is the models directory setup_windows.py made: ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 and Multilingual-kimodo.
setlocal
if "%~4"=="" (echo usage: %~nx0 PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options] 1>&2 & exit /b 2)
set "PYTHON=%~1"
set "MODELS=%~2"
set "TOKEN=%~3"
set "PORT=%~4"
rem Before shift, which moves %0 too.
set "HERE=%~dp0"
set "OPTIONS="
shift & shift & shift & shift
:options
if "%~1"=="" goto run
set OPTIONS=%OPTIONS% %1
shift
goto options
:run
set "CHECKPOINTS_DIR=%MODELS%"
set "HF_HUB_OFFLINE=1"
rem -X utf8: Windows would otherwise write the log in the console code page, which not every path fits.
"%PYTHON%" -I -X utf8 "%HERE%server.py" --backend ardy --device cuda --token-file "%TOKEN%" --port %PORT% ^
  --text-model "%MODELS%\Multilingual-kimodo"%OPTIONS%
exit /b %errorlevel%
