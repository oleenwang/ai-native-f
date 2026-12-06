@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem ---------------------------------------------------------------------------
rem  启动开发版。
rem
rem  构建只在源码真的改动后才跑 —— vite build 要 2.5 秒，每次都跑纯属白等。
rem  时间戳比较和启动逻辑都在 tools\dev-launch.mjs 里。
rem
rem  参数：
rem    启动.cmd --rebuild   强制重新构建
rem    启动.cmd --no-build  完全不构建
rem
rem  两个坑（都实测踩过）：
rem  1) ELECTRON_RUN_AS_NODE 被继承时，Electron 会以纯 Node 模式运行，
rem     require('electron') 拿到包路径而不是 API，main.cjs 第一行就崩：
rem     TypeError: Cannot read properties of undefined (reading 'disableHardwareAcceleration')
rem  2) 路径要用 %~dp0 展开成绝对路径。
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

"%NODE%" "%HERE%tools\dev-launch.mjs" %*
set "CODE=%errorlevel%"
if not "%CODE%"=="0" (
  echo.
  echo [错误] 启动失败，退出码 %CODE%。
  pause
)
exit /b %CODE%
