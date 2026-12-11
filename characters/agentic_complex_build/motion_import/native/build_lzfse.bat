@echo off
rem Builds the LZFSE decoder library keys_v2 loads (AAC_LZFSE_LIB) from lzfse\ to %1 (a .dll path) with the Visual Studio
rem x64 C tools, the CRT linked in, upstream code with its warnings off; its objects go to a scratch directory under %TEMP%.
setlocal
if "%~1"=="" (echo usage: build_lzfse.bat ^<output.dll^> & exit /b 1)
if not "%~2"=="" (echo usage: build_lzfse.bat ^<output.dll^> & exit /b 1)
set "SRC=%~dp0lzfse\"
set "OUT=%~f1"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" (echo build_lzfse.bat: vswhere.exe not found & exit /b 1)
set "WORK=%TEMP%\lzfse-decode-%RANDOM%%RANDOM%"
if exist "%WORK%\" rmdir /s /q "%WORK%"
mkdir "%WORK%" || exit /b 1
rem Through a file: for /f would hand the quoted path with (x86) in it to cmd /c, which drops its quotes.
"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath > "%WORK%\vs-path.txt"
set "VS="
set /p VS=<"%WORK%\vs-path.txt"
if not defined VS (echo build_lzfse.bat: no Visual Studio with the C++ x64 tools & rmdir /s /q "%WORK%" & exit /b 1)
set "VSCMD_START_DIR=%WORK%"
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 (echo build_lzfse.bat: vcvars64.bat failed & rmdir /s /q "%WORK%" & exit /b 1)
pushd "%WORK%"
cl /nologo /LD /O2 /MT /W0 /DLZFSE_DLL /DLZFSE_DLL_EXPORTS "%SRC%lzfse_decode.c" "%SRC%lzfse_decode_base.c" ^
    "%SRC%lzfse_fse.c" "%SRC%lzvn_decode_base.c" /Fe:lzfse-decode.dll
set "CODE=%errorlevel%"
popd
if "%CODE%"=="0" copy /y "%WORK%\lzfse-decode.dll" "%OUT%" >nul || set "CODE=1"
rmdir /s /q "%WORK%"
if not "%CODE%"=="0" (echo build_lzfse.bat: cl failed with %CODE% & exit /b 1)
echo build_lzfse.bat: built %OUT%
