@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem ---------------------------------------------------------------------------
rem  启动开发版：先构建前端，再用 node_modules 里的 Electron 起 electron/main.cjs。
rem  这样改完源码点一下就能看效果（打包版有自己的 dist 副本，不吃这次构建）。
rem
rem  两个坑，都实测踩过：
rem  1) 所有路径用 %~dp0 展开成绝对路径 —— start / Start-Process 的工作目录
rem     不一定是脚本所在目录，相对路径会解析失败。
rem  2) 必须清掉 ELECTRON_RUN_AS_NODE。这个环境变量一旦被继承（在 Node 里跑
rem     过东西、或从带它的父进程启动），Electron 会以「纯 Node」模式运行，
rem     `require('electron')` 拿到的是包路径而不是 API，main.cjs 第一行就崩：
rem     TypeError: Cannot read properties of undefined (reading 'disableHardwareAcceleration')
rem ---------------------------------------------------------------------------

set "ELECTRON_RUN_AS_NODE="
set "HERE=%~dp0"

set "NODE="
where node >nul 2>nul && set "NODE=node"
if not defined NODE (
  if exist "C:\Users\oleen\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" (
    set "NODE=C:\Users\oleen\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
  )
)
if not defined NODE (
  echo [错误] 找不到 Node.js。
  echo        请安装 Node 18+，或把 node.exe 所在目录加入 PATH。
  echo.
  pause
  exit /b 1
)

if not exist "%HERE%node_modules\electron\dist\electron.exe" (
  echo [错误] 找不到 Electron 运行时：
  echo        %HERE%node_modules\electron\dist\electron.exe
  echo.
  pause
  exit /b 1
)

echo [1/2] 构建前端 ...
"%NODE%" "%HERE%node_modules\vite\bin\vite.js" build
if errorlevel 1 (
  echo.
  echo [错误] 构建失败，应用不会启动。
  pause
  exit /b 1
)

echo.
echo [2/2] 启动 Weave（开发版）...
set "WEAVE_SHOW=1"
powershell -NoProfile -Command "$env:ELECTRON_RUN_AS_NODE=''; $env:WEAVE_SHOW='1'; Start-Process -FilePath '%HERE%node_modules\electron\dist\electron.exe' -ArgumentList '%HERE%electron\main.cjs' -WorkingDirectory '%HERE%'"
if errorlevel 1 (
  echo.
  echo [错误] 启动失败。
  pause
  exit /b 1
)
echo.
echo 已启动。关闭这个黑窗口不会关掉应用。
exit /b 0
