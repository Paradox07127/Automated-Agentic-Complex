@echo off
rem Builds the music-decode tool to %1 (an .exe path) with the Visual Studio x64 C++ tools, the CRT linked in; its objects go
rem to a scratch directory under %TEMP%. Media Foundation's DLLs are delay-loaded, so that a Windows without them gets
rem music-decode's own message instead of a loader failure.
setlocal
if "%~1"=="" (echo usage: build_music.bat ^<output.exe^> & exit /b 1)
if not "%~2"=="" (echo usage: build_music.bat ^<output.exe^> & exit /b 1)
set "HERE=%~dp0"
set "OUT=%~f1"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" (echo build_music.bat: vswhere.exe not found & exit /b 1)
set "WORK=%TEMP%\music-decode-%RANDOM%%RANDOM%"
if exist "%WORK%\" rmdir /s /q "%WORK%"
mkdir "%WORK%" || exit /b 1
rem Through a file: for /f would hand the quoted path with (x86) in it to cmd /c, which drops its quotes.
"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath > "%WORK%\vs-path.txt"
set "VS="
set /p VS=<"%WORK%\vs-path.txt"
if not defined VS (echo build_music.bat: no Visual Studio with the C++ x64 tools & rmdir /s /q "%WORK%" & exit /b 1)
set "VSCMD_START_DIR=%WORK%"
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 (echo build_music.bat: vcvars64.bat failed & rmdir /s /q "%WORK%" & exit /b 1)
pushd "%WORK%"
cl /nologo /O2 /MT /W3 /EHsc /utf-8 /D_CRT_SECURE_NO_WARNINGS /DUNICODE /D_UNICODE "%HERE%music_decode.cpp" /Fe:music-decode.exe ^
    /link mfplat.lib mfreadwrite.lib mfuuid.lib wmcodecdspuuid.lib ole32.lib delayimp.lib ^
    /DELAYLOAD:mfplat.dll /DELAYLOAD:mfreadwrite.dll
set "CODE=%errorlevel%"
popd
if "%CODE%"=="0" copy /y "%WORK%\music-decode.exe" "%OUT%" >nul || set "CODE=1"
rmdir /s /q "%WORK%"
if not "%CODE%"=="0" (echo build_music.bat: cl failed with %CODE% & exit /b 1)
echo build_music.bat: built %OUT%
