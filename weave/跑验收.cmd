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

echo 正在跑全套验收（21 个套件，约 15-25 分钟）...
echo 每个套件之间会自动清理残留进程，失败会重试一次。
echo.
"%NODE%" tools\regress.mjs
set "CODE=%errorlevel%"
echo.
if "%CODE%"=="0" (
  echo [通过] 全部套件绿。
) else (
  echo [失败] 有套件没通过，往上翻看红色那几行。
)
pause
exit /b %CODE%
