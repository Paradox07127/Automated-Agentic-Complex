@echo off
rem Builds ac-helper.exe, the C12 platform helper for Windows, into <repo>\.local\build\helper-windows\.
rem Needs Visual Studio 2022 or its Build Tools with the C++ x64 tools; links system libraries only. third_party.ps1 fetches
rem the pinned speech runtime (its header, and the DLLs ac-helper.exe loads at run time) first.
setlocal
set "SRC=%~dp0src"
for %%i in ("%~dp0..\..\..") do set "OUT=%%~fi\.local\build\helper-windows"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" (echo build.bat: vswhere.exe not found & exit /b 1)
if not exist "%OUT%\" mkdir "%OUT%"
rem Windows PowerShell needs its own modules even when the build inherited PowerShell 7's module path.
set "PSModulePath="
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0third_party.ps1" -Out "%OUT%"
if errorlevel 1 (echo build.bat: third_party.ps1 failed & exit /b 1)
set "SHERPA=%OUT%\third_party\sherpa-onnx-v2.0.2-win-x64-shared-MT-Release-no-tts"
rem Through a file: for /f would hand the quoted path with (x86) in it to cmd /c, which drops its quotes.
"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath > "%OUT%\vs-path.txt"
set "VS="
set /p VS=<"%OUT%\vs-path.txt"
if not defined VS (echo build.bat: no Visual Studio with the C++ x64 tools & exit /b 1)
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 (echo build.bat: vcvars64.bat failed & exit /b 1)
pushd "%OUT%" || exit /b 1
rem The manifest and version resource (ac-helper.rc); the linker makes no manifest of its own.
rc /nologo /i "%~dp0." /fo ac-helper.res "%~dp0ac-helper.rc"
if errorlevel 1 goto finish
set "LIBS=user32.lib advapi32.lib dwmapi.lib shcore.lib version.lib ole32.lib shell32.lib uuid.lib wtsapi32.lib pdh.lib d3d11.lib dxgi.lib windowscodecs.lib runtimeobject.lib bcrypt.lib oleaut32.lib oleacc.lib uiautomationcore.lib"
rem ac-helper.pdb beside the exe reads the minidumps a crash leaves next to helper.log; the exe names it without a path.
cl /nologo /MP /std:c++17 /O2 /MT /EHsc /W4 /Zi /utf-8 /DUNICODE /D_UNICODE /DWINVER=0x0A00 /D_WIN32_WINNT=0x0A00 /I "%SHERPA%\include" /I . "%SRC%\*.cpp" ac-helper.res /Fe:ac-helper.exe /link /MANIFEST:NO /DEBUG /PDBALTPATH:ac-helper.pdb /OPT:REF /OPT:ICF %LIBS%
if errorlevel 1 goto finish
if /i "%~1"=="--test" (
  cl /nologo /std:c++17 /EHsc /utf-8 /DUNICODE /D_UNICODE "%~dp0tests\browser_private_test.cpp" "%SRC%\json.cpp" /Fe:browser_private_test.exe /link user32.lib
  if errorlevel 1 goto finish
  browser_private_test.exe
  if errorlevel 1 goto finish
  cl /nologo /std:c++17 /EHsc /utf-8 "%~dp0tests\ancestors_test.cpp" /Fe:ancestors_test.exe
  if errorlevel 1 goto finish
  ancestors_test.exe
  if errorlevel 1 goto finish
  cl /nologo /std:c++17 /EHsc /MT /utf-8 /DUNICODE /D_UNICODE /DWINVER=0x0A00 /D_WIN32_WINNT=0x0A00 "%~dp0tests\tree_test.cpp" crash.obj json.obj ops*.obj tree.obj uia.obj /Fe:tree_test.exe /link %LIBS%
  if errorlevel 1 goto finish
  rem A crash has a negative code, which "if errorlevel 1" lets through.
  tree_test.exe || goto finish
  cl /nologo /std:c++17 /EHsc /utf-8 /DUNICODE /D_UNICODE "%~dp0tests\secure_names_test.cpp" "%SRC%\json.cpp" /Fe:secure_names_test.exe /link user32.lib
  if errorlevel 1 goto finish
  cl /nologo /std:c++17 /EHsc /W4 /utf-8 /DUNICODE /D_UNICODE "%~dp0tests\input_step_test.cpp" "%SRC%\json.cpp" /Fe:input_step_test.exe /link user32.lib
  if errorlevel 1 goto finish
  input_step_test.exe
  if errorlevel 1 goto finish
  cl /nologo /std:c++17 /EHsc /W4 /utf-8 "%~dp0tests\ocr_lines_test.cpp" /Fe:ocr_lines_test.exe
  if errorlevel 1 goto finish
  ocr_lines_test.exe
  if errorlevel 1 goto finish
  secure_names_test.exe "%~dp0..\..\..\protocol\C12-platform-helper\examples\secure-names.json"
)
:finish
set "CODE=%errorlevel%"
popd
if not "%CODE%"=="0" (echo build.bat: build or test failed with %CODE% & exit /b 1)
echo build.bat: built "%OUT%\ac-helper.exe"
