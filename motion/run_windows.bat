@echo off
rem Runs the motion service on this PC: ARDY on CUDA, with Qwen3-8B in llama.cpp (Vulkan) as its text encoder.
rem usage: run_windows.bat PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options, e.g. --text-idle-s 20]
rem MODELS_DIR is the models directory setup_windows.py made: ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60, Qwen3-8B-Q4_K_M.gguf,
rem kimodo-qwen3-projection\qwen3_8b_projection.safetensors and llama.cpp\llama-server.exe; embeddings are cached per
rem encoder in MODELS_DIR\embed-cache-<encoder>.npz (server.py adds the encoder's name), since another quantization encodes
rem a prompt differently. Another quantization: --text-model MODELS_DIR\Qwen3-8B-Q6_K.gguf among the options.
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
rem -X utf8: Chinese prompts reach the log, which Windows would otherwise write in the console code page.
"%PYTHON%" -I -X utf8 "%HERE%server.py" --backend ardy --device cuda --token-file "%TOKEN%" --port %PORT% ^
  --text-encoder llama --text-model "%MODELS%\Qwen3-8B-Q4_K_M.gguf" --llama-server "%MODELS%\llama.cpp\llama-server.exe" ^
  --text-projection "%MODELS%\kimodo-qwen3-projection\qwen3_8b_projection.safetensors" ^
  --embed-cache "%MODELS%\embed-cache.npz"%OPTIONS%
exit /b %errorlevel%
