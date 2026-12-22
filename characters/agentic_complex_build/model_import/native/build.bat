@echo off
rem Builds the image library images.py loads to %1 (a .dll path) with the Visual Studio
rem x64 C tools, the CRT linked in, upstream code with its warnings off; its objects go to a scratch directory under %TEMP%.
setlocal
if "%~1"=="" (echo usage: build.bat ^<output.dll^> & exit /b 1)
if not "%~2"=="" (echo usage: build.bat ^<output.dll^> & exit /b 1)
set "SRC=%~dp0"
set "OUT=%~f1"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" (echo build.bat: vswhere.exe not found & exit /b 1)
rem A name already taken is another build's: take a new one, never remove it.
set "TRIES=0"
:claim
set /a TRIES+=1
set "WORK=%TEMP%\image-decode-%RANDOM%%RANDOM%"
mkdir "%WORK%" 2>nul && goto claimed
if %TRIES% lss 10 goto claim
echo build.bat: no scratch directory could be made under "%TEMP%" & exit /b 1
:claimed
rem Through a file: for /f would hand the quoted path with (x86) in it to cmd /c, which drops its quotes.
"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath > "%WORK%\vs-path.txt"
set "VS="
set /p VS=<"%WORK%\vs-path.txt"
if not defined VS (echo build.bat: no Visual Studio with the C++ x64 tools & rmdir /s /q "%WORK%" & exit /b 1)
set "VSCMD_START_DIR=%WORK%"
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 (echo build.bat: vcvars64.bat failed & rmdir /s /q "%WORK%" & exit /b 1)
pushd "%WORK%" || (echo build.bat: cannot enter "%WORK%" & rmdir /s /q "%WORK%" & exit /b 1)
cl /nologo /LD /O2 /MT /W0 /DNDEBUG "%SRC%image.c" "%SRC%bc7enc.c" /Fe:image-decode.dll
set "CODE=%errorlevel%"
popd
if "%CODE%"=="0" copy /y "%WORK%\image-decode.dll" "%OUT%" >nul || set "CODE=1"
rmdir /s /q "%WORK%"
if not "%CODE%"=="0" (echo build.bat: cl failed with %CODE% & exit /b 1)
echo build.bat: built "%OUT%"
