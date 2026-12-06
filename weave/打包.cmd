@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "NODE="
where node >nul 2>nul && set "NODE=node"
if not defined NODE (
  if exist "C:\Users\oleen\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" (
    set "NODE=C:\Users\oleen\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
  )
)
if not defined NODE (
  echo [错误] 找不到 Node.js。
  echo.
  pause
  exit /b 1
)

echo [1/3] 构建前端 ...
"%NODE%" node_modules\vite\bin\vite.js build
if errorlevel 1 ( echo [错误] 构建失败。& pause & exit /b 1 )

echo.
echo [2/3] 打包便携版 ...
"%NODE%" tools\package.mjs
if errorlevel 1 ( echo [错误] 打包失败。& pause & exit /b 1 )

echo.
echo [3/3] 校验打包产物 ...
"%NODE%" tools\verify-package.mjs
set "CODE=%errorlevel%"
echo.
if "%CODE%"=="0" (
  echo [完成] 便携版在 release\ 目录下。
) else (
  echo [失败] 打包产物校验没通过。
)
pause
exit /b %CODE%
