@echo off
rem Runs the mocap service on this PC: gemx_fah on CUDA when its weights are there, else instant.
rem usage: run_windows.bat PYTHON WEIGHTS_DIR TOKEN_FILE PORT [server.py options, e.g. --instanthmr-dir DIR]
rem PYTHON is the venv setup_windows.py made; WEIGHTS_DIR holds the weights server.py looks for (--weights-dir).
setlocal
if "%~4"=="" (echo usage: %~nx0 PYTHON WEIGHTS_DIR TOKEN_FILE PORT [server.py options] 1>&2 & exit /b 2)
set "PYTHON=%~1"
set "WEIGHTS=%~2"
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
rem onnxruntime's CUDA provider loads CUDA and cuDNN from the DLL search path, which on Windows has torch's copies only
rem once torch is imported; without them instant falls back to the CPU.
for %%P in ("%PYTHON%") do set "PATH=%%~dpP..\Lib\site-packages\torch\lib;%PATH%"
rem -X utf8: paths and errors reach the log, which Windows would otherwise write in the console code page.
"%PYTHON%" -I -X utf8 "%HERE%server.py" --device cuda --token-file "%TOKEN%" --port %PORT% --weights-dir "%WEIGHTS%"%OPTIONS%
exit /b %errorlevel%
