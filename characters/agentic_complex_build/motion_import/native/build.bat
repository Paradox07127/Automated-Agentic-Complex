@echo off
rem Builds one of native_library's targets to %2 with the Visual Studio x64 C tools, the CRT linked in: the tools fbx and
rem music (an .exe path), the libraries lzfse and image (a .dll path). Its objects go to a scratch directory under %TEMP%.
setlocal
if "%~2"=="" goto usage
if not "%~3"=="" goto usage
for %%T in (fbx music lzfse image) do if "%~1"=="%%T" goto known
:usage
echo usage: build.bat fbx^|music^|lzfse^|image ^<output^>
exit /b 1
:known
set "HERE=%~dp0"
set "IMAGE=%~dp0..\..\model_import\native"
set "OUT=%~f2"
set "BUILT=built%~x2"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" (echo build.bat: vswhere.exe not found & exit /b 1)
rem A name already taken is another build's: take a new one, never remove it.
set "TRIES=0"
:claim
set /a TRIES+=1
set "WORK=%TEMP%\aac-%~1-%RANDOM%%RANDOM%"
mkdir "%WORK%" 2>nul && goto claimed
if %TRIES% lss 10 goto claim
echo build.bat: no scratch directory could be made under "%TEMP%"
exit /b 1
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
goto %~1

:fbx
rem The manifest makes the process code page UTF-8, so argv, stat and fopen take the UTF-8 paths ufbx itself opens as UTF-16.
> utf8.manifest (
    echo ^<?xml version="1.0" encoding="UTF-8" standalone="yes"?^>
    echo ^<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"^>
    echo   ^<application xmlns="urn:schemas-microsoft-com:asm.v3"^>
    echo     ^<windowsSettings^>
    echo       ^<activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings"^>UTF-8^</activeCodePage^>
    echo     ^</windowsSettings^>
    echo   ^</application^>
    echo ^</assembly^>
)
cl /nologo /O2 /MT /W3 /D_CRT_SECURE_NO_WARNINGS /DUFBX_NO_SUBDIVISION /DUFBX_NO_TESSELLATION /DUFBX_NO_GEOMETRY_CACHE ^
    /DUFBX_NO_SKINNING_EVALUATION /DUFBX_NO_ANIMATION_BAKING /DUFBX_NO_FORMAT_OBJ "%HERE%ufbx.c" "%HERE%fbx_tool.c" ^
    /Fe:%BUILT% /link /MANIFEST:EMBED /MANIFESTINPUT:utf8.manifest
goto compiled

:music
rem Media Foundation's DLLs are delay-loaded, so that a Windows without them gets music-decode's own message instead of a
rem loader failure.
cl /nologo /O2 /MT /W3 /EHsc /utf-8 /D_CRT_SECURE_NO_WARNINGS /DUNICODE /D_UNICODE "%HERE%music_decode.cpp" /Fe:%BUILT% ^
    /link mfplat.lib mfreadwrite.lib mfuuid.lib wmcodecdspuuid.lib ole32.lib delayimp.lib ^
    /DELAYLOAD:mfplat.dll /DELAYLOAD:mfreadwrite.dll
goto compiled

:lzfse
cl /nologo /LD /O2 /MT /W0 /DLZFSE_DLL /DLZFSE_DLL_EXPORTS "%HERE%lzfse\lzfse_decode.c" "%HERE%lzfse\lzfse_decode_base.c" ^
    "%HERE%lzfse\lzfse_fse.c" "%HERE%lzfse\lzvn_decode_base.c" /Fe:%BUILT%
goto compiled

:image
cl /nologo /LD /O2 /MT /W0 /DNDEBUG "%IMAGE%\image.c" "%IMAGE%\bc7enc.c" /Fe:%BUILT%

:compiled
set "CODE=%errorlevel%"
popd
if "%CODE%"=="0" copy /y "%WORK%\%BUILT%" "%OUT%" >nul || set "CODE=1"
rmdir /s /q "%WORK%"
if not "%CODE%"=="0" (echo build.bat: cl failed with %CODE% & exit /b 1)
echo build.bat: built "%OUT%"
