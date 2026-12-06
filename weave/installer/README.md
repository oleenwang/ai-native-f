# Weave 安装器（纯 PowerShell，零外部依赖）

把 `release/weave-<version>-win-x64/` 便携版包装成「可安装」的 setup 目录：
`Install.ps1` 负责复制 + 校验 + 快捷方式 + 卸载注册表项，`Uninstall.ps1` 负责干净卸载。

## 为什么不是 NSIS / electron-builder

这个项目里**没有 npm / pnpm / electron-builder，也装不了 NSIS**，所以任何常规安装器
构建链都跑不起来。而安装一个已经能运行的 Electron 应用，真正要做的事只有四件：

1. 把文件复制到固定目录；
2. 按清单校验每个文件的 sha256，坏包不装；
3. 建桌面 / 开始菜单快捷方式；
4. 在 `HKCU\...\Uninstall` 写一条卸载项。

这四件事 PowerShell 都能做，于是安装器本身就是**可读、可审计的脚本**，不需要编译，
也不引入二进制黑盒。代价是没有压缩、没有签名、没有自动更新 —— 都在下面的「限制」里写清楚。

## 生成安装包

```powershell
# 1) 先出便携版（已有的流程，产物约 358 MB）
node weave/tools/package.mjs

# 2) 再生成安装包
node weave/tools/make-installer.mjs
#   -> release/weave-0.2.0-setup/
```

产物结构：

```
release/weave-0.2.0-setup/
  Install.ps1                安装逻辑（支持 -DryRun / -NoPath / -DesktopShortcut / -StartMenu）
  Uninstall.ps1              卸载逻辑（不删用户数据）
  README.txt                 给最终用户读的说明
  0.2.0-manifest.json        文件清单 + 每个文件的 sha256（安装时的唯一信任源）
  payload/                   便携版完整副本（Install.ps1 只从这里复制）
```

### fixture 模式（验收用）

```powershell
node weave/tools/make-installer.mjs --fake
node weave/tools/make-installer.mjs --fake --out tmp/my-fixture
# 等价写法：$env:WEAVE_INSTALLER_FIXTURE='1'
```

fixture 模式走**完全相同**的流程（manifest → payload → Install.ps1），只把 358 MB 的负载
换成 8 个几十字节的小文件。`verify-installer.mjs` 靠它把安装/卸载/损坏检测真跑一遍，
而不用每次复制整个 Electron 运行时。fixture 产物顶部会标注「这是 fixture 测试负载」，
**不要拿去分发**。

## 安装

```powershell
# 预览（不写盘）
powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1 -DryRun

# 默认安装到 %LOCALAPPDATA%\Programs\Weave，创建桌面/开始菜单快捷方式
powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1

# 自定义
powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1 `
  -Dir "D:\Apps\Weave" -DesktopShortcut:$false -StartMenu -NoPath
```

安装位置：`%LOCALAPPDATA%\Programs\Weave`（用户目录，**不需要管理员权限**，不触发 UAC）。
安装完成后还会在程序目录写 `install.json`（版本、时间、文件数）和一份 manifest，便于事后核对。

安装时发生了什么：

1. **按 manifest 校验**：逐个文件比对 `size` 与 `sha256`，任何不一致立即中止；
2. **先写 `.tmp` 再 rename**：目标位置不会出现「看起来装好了、其实是半个 exe」；
3. **旧版本备份**：已安装旧版本时先把旧目录改名为 `<dir>.weave-old`，新版本全部成功后才删除；
   中途失败会删掉半成品并把旧目录还原；
4. 复制 `Uninstall.ps1` / manifest / README 到程序目录（安装包目录丢了也能卸载）；
5. 创建快捷方式（WScript.Shell COM，指向 `Weave.exe`）；
6. 写 `HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Weave`
   （DisplayName / DisplayVersion / Publisher / InstallLocation / DisplayIcon /
   UninstallString / QuietUninstallString / InstallDate / EstimatedSize）；
7. 默认把安装目录追加到 `HKCU:\Environment` 的 `Path`（`-NoPath` 可关掉）。

## 卸载

任选其一：

- 设置 → 应用 → 已安装的应用 → Weave → 卸载（走注册表里的 `UninstallString`）；
- 直接运行程序目录里的 `Uninstall.ps1`：
  `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Programs\Weave\Uninstall.ps1"`

卸载会删除：程序目录、桌面/开始菜单快捷方式、卸载注册表项、用户 PATH 里的安装目录条目。
卸载**不会**删除 `%USERPROFILE%\Documents\Weave`（插件、规则、抓取产物、审计日志）——
这是用户数据，重装后应当还在；脚本会明确打印「用户数据已保留」。
卸载时会先要求退出 Weave；若 exe 被占用，会重试 3 次后报错，而不是假装卸载成功。

## 安全设计

- **manifest 是唯一信任源**：`Install.ps1` 不硬编码文件列表，只认清单；改一个字节就装不上。
- **不用管理员权限**：全部写 `HKCU` 和用户目录，避免 UAC 提权带来的攻击面。
- **防呆删除**：安装/卸载都拒绝把目标设为盘根、`%USERPROFILE%`、`%LOCALAPPDATA%` 这类目录。
- **回滚**：覆盖安装失败时旧目录原样还原，注册表项与半成品一并清理。
- **测试钩子**：`-ShortcutRoot` / `-RegKeyName` 只给自动验收用（把快捷方式、注册表项重定向到
  临时位置）；正常安装不要传，否则快捷方式和卸载项会落在非标准位置。

## 验收

```powershell
node weave/tools/verify-installer.mjs   # 63 项断言：生成、manifest、干跑、静态检查、真安装、卸载、损坏检测
node weave/tools/verify-package.mjs     # 便携版仍能启动（13/13，不受安装器影响）
```

验收用 fixture 安装包真跑一遍完整流程，安装目标、快捷方式、注册表项全部重定向到
`tmp/verify-installer/` 和 `Uninstall\WeaveVerify-<pid>`，不会污染真实桌面和「应用」列表。
唯一会动到的真实环境是用户 PATH（安装器的默认行为，必须一起验）：开始时记录原值，
结束时无论成败都还原。

## 限制（说清楚比假装没有好）

- **没有自动更新**：安装器只负责首次安装/覆盖安装；升级要重新下载 setup 并覆盖安装。
- **未签名**：`Install.ps1` 可能被 SmartScreen/下载标记拦一下，需要在文件属性里「解除锁定」
  （`Get-ChildItem -Recurse | Unblock-File`），运行时确认「仍要运行」。
- **安装包体积 = 便携版体积**（约 358 MB，Electron 运行时占大头）；没有压缩，因为项目里没有压缩工具。
- **PATH 修改不广播** `WM_SETTINGCHANGE`：已经打开的终端看不到，新开终端即可。
- **不是单文件 exe**：setup 是一个目录，分发时压成 zip 即可；没有自解压 exe 桩是因为没有打包器，
  自己拼 exe 桩只会增加损坏风险。
- **无静默安装参数**：脚本本身可脚本化（`-Dir` 等），但没有 MSI 那种 `/qn` 语义。
- **卸载需要文件未被占用**：Weave 正在运行时会重试后报错，需要先退出应用。
