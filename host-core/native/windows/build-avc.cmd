@echo off
setlocal
for /f "usebackq tokens=*" %%i in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSROOT=%%i"
if not defined VSROOT exit /b 1
call "%VSROOT%\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
cl /nologo /std:c++17 /EHsc /O2 /MT /LD /Fo:build\AvcEncoder.obj AvcEncoder.cpp /link /OUT:build\ShowerAvc.dll /IMPLIB:build\ShowerAvc.lib mfplat.lib mfuuid.lib wmcodecdspuuid.lib ole32.lib strmiids.lib
exit /b %errorlevel%
