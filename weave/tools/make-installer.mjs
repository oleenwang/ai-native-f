#!/usr/bin/env node
// 生成 Weave 的「安装包」——一个自包含的目录，里面放安装脚本 + 应用负载 + 文件清单。
//
// 为什么不是 NSIS / electron-builder 的 .exe：
//   这个项目里没有 npm / pnpm / electron-builder，也就装不上任何打包器。
//   而安装一个便携应用真正要做的事只有四件：复制文件、校验完整性、建快捷方式、
//   写卸载注册表项。这四件事 PowerShell 都能干，所以安装器本身就是可读的脚本，
//   用户能审计，我们也能用 Node 直接验收，不需要编译链。
//
// 为什么用「setup 目录」而不是单文件自解压 exe：
//   在没有压缩/打包工具的前提下，把 358 MB 负载塞进一个 exe 只能靠自己拼 exe 桩，
//   既容易坏又没有任何收益。目录形式一样是「解压即安装」：用户拿到 setup 目录，
//   运行 Install.ps1 即完成安装。真正需要分发的单文件时，把 setup 目录压成 zip 即可。
//
// 产物（默认 release/weave-<version>-setup/）：
//   Install.ps1                 安装逻辑（支持 -DryRun）
//   Uninstall.ps1               卸载逻辑（不删用户数据）
//   README.txt                  给用户看的说明
//   <version>-manifest.json     文件清单 + 每个文件的 sha256
//   payload/                    应用负载（便携版的完整副本）
//
// 用法：
//   node weave/tools/make-installer.mjs              # 真实包：复制并哈希 358 MB 便携版
//   node weave/tools/make-installer.mjs --fake       # 测试包：几十字节的假负载，供验收用
//   node weave/tools/make-installer.mjs --fake --out tmp/xxx
//   环境变量 WEAVE_INSTALLER_FIXTURE=1 等价于 --fake（给不愿传参的调用方）
//
// --fake 存在的原因：验收要真的跑安装/卸载/损坏检测，但复制 358 MB 会让每次验收都很慢。
// fixture 模式保留完全相同的 manifest -> payload -> Install.ps1 数据流，只把负载换成小文件，
// 因此安装逻辑被真实执行，而耗时只剩毫秒级。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const repoRoot = path.resolve(weaveRoot, '..')

const pkg = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'package.json'), 'utf8'))
const version = pkg.version ?? '0.0.0'

const PRODUCT = 'Weave'
const PUBLISHER = 'Weave'
const ENTRY = 'Weave.exe'
const MANIFEST_NAME = `${version}-manifest.json`

function log(message) {
  console.log(`  ${message}`)
}

function parseArgs(argv) {
  const options = { fake: process.env.WEAVE_INSTALLER_FIXTURE === '1', out: null, source: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--fake') options.fake = true
    else if (arg === '--out') options.out = argv[(i += 1)]
    else if (arg === '--source') options.source = argv[(i += 1)]
    else if (arg === '--help' || arg === '-h') {
      console.log('用法: node weave/tools/make-installer.mjs [--fake] [--out <目录>] [--source <便携目录>]')
      process.exit(0)
    } else {
      console.error(`未知参数：${arg}`)
      process.exit(1)
    }
  }
  return options
}

const options = parseArgs(process.argv.slice(2))

const sourceDir = options.source ?? path.join(repoRoot, 'release', `weave-${version}-win-x64`)
const outDir =
  options.out ??
  path.join(repoRoot, options.fake ? 'tmp' : 'release', options.fake ? `weave-${version}-setup-fixture` : `weave-${version}-setup`)

/** 收集目录下所有文件，返回 posix 相对路径（manifest 里统一用 /，跨平台可读）。 */
function collectFiles(dir, base = '') {
  const files = []
  if (!fs.existsSync(dir)) return files
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = base ? `${base}/${entry.name}` : entry.name
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...collectFiles(full, relative))
    else files.push({ relative, full })
  }
  return files
}

/** sha256。大文件用流式读取，避免把 250 MB 的 Weave.exe 整个读进内存。 */
async function sha256File(file) {
  const hash = crypto.createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', resolve)
    stream.on('error', reject)
  })
  return hash.digest('hex')
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

/**
 * 写 PowerShell 脚本时必须带 UTF-8 BOM。
 * 为什么：Windows PowerShell 5.1 读取无 BOM 的 .ps1 时会按当前系统 ANSI 代码页解码，
 * 中文注释会变成乱码，个别字符甚至会破坏语法。BOM 让 5.1 和 7 都按 UTF-8 读。
 * 另外统一 CRLF 换行，避免旧版记事本查看时全挤成一行。
 */
function writePowerShell(file, text) {
  const normalized = text.replace(/\r?\n/g, '\r\n')
  fs.writeFileSync(file, '\uFEFF' + normalized, 'utf8')
}

/** 模板里的 __XXX__ 占位符换成真实值。用 split/join 而不是 replaceAll，避免值里的 $ 被当成替换模式。 */
function fillTemplate(text) {
  const values = {
    __PRODUCT__: PRODUCT,
    __VERSION__: version,
    __PUBLISHER__: PUBLISHER,
    __ENTRY__: ENTRY,
    __MANIFEST__: MANIFEST_NAME,
  }
  let result = text
  for (const [token, value] of Object.entries(values)) result = result.split(token).join(value)
  return result
}

/* --------------------------------------------------------------------------
 * 1. 准备负载目录
 * ------------------------------------------------------------------------ */

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })
const payloadDir = path.join(outDir, 'payload')

if (options.fake) {
  // fixture：结构上模仿便携版的关键路径，但每个文件只有几十~几百字节。
  // 保留 Weave.exe / resources/app/* 这些 Install.ps1 和验收会检查的真实路径。
  const fixture = {
    'Weave.exe': `#!/fake-electron\nWeave ${version} fixture executable\n${'-'.repeat(64)}\n`,
    'README.txt': `Weave ${version} — 便携版（fixture）\n`,
    'locales/en-US.pak': 'fake locale pak\n',
    'resources/app/package.json': JSON.stringify(
      { name: 'weave', productName: PRODUCT, version, main: 'electron/main.cjs' },
      null,
      2,
    ),
    'resources/app/dist/index.html': '<!doctype html><title>Weave fixture</title>\n',
    'resources/app/electron/main.cjs': "console.log('fixture main')\n",
    'resources/app/electron/preload.cjs': "console.log('fixture preload')\n",
    'resources/app/weave-mcp.cjs': "console.log('fixture mcp')\n",
  }
  for (const [relative, content] of Object.entries(fixture)) {
    const target = path.join(payloadDir, ...relative.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content, 'utf8')
  }
  log('fixture 模式：已生成假负载（不复制真实便携包）')
} else {
  if (!fs.existsSync(sourceDir)) {
    console.error(`便携版目录不存在：${sourceDir}`)
    console.error('先运行 node weave/tools/package.mjs，或用 --fake 生成测试用安装包。')
    process.exit(1)
  }
  log(`源目录   ${sourceDir}`)
  // fs.cpSync 是 Node 自带的递归复制，不需要任何外部工具。
  fs.cpSync(sourceDir, payloadDir, { recursive: true })
}

/* --------------------------------------------------------------------------
 * 2. 生成 manifest（文件清单 + sha256）
 * ------------------------------------------------------------------------ */

const payloadFiles = collectFiles(payloadDir).sort((a, b) => a.relative.localeCompare(b.relative))
if (!payloadFiles.length) {
  console.error(`负载目录是空的：${payloadDir}`)
  process.exit(1)
}

const startedAt = Date.now()
const entries = []
let totalBytes = 0
for (const file of payloadFiles) {
  const size = fs.statSync(file.full).size
  const sha256 = await sha256File(file.full)
  entries.push({ path: file.relative, size, sha256 })
  totalBytes += size
}

const manifest = {
  schema: 'weave-installer-manifest/1',
  product: PRODUCT,
  version,
  publisher: PUBLISHER,
  entry: ENTRY,
  fixture: options.fake,
  generatedAt: new Date().toISOString(),
  payloadDir: 'payload',
  fileCount: entries.length,
  totalBytes,
  files: entries,
}

fs.writeFileSync(path.join(outDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
log(`清单   ${MANIFEST_NAME}（${entries.length} 个文件，sha256 已算完 ${Date.now() - startedAt} ms）`)

/* --------------------------------------------------------------------------
 * 3. 安装脚本
 * ------------------------------------------------------------------------ */

const installScript = String.raw`# Weave 安装脚本（纯 PowerShell，零外部依赖）
#
# 为什么用脚本而不是 exe：项目里没有 npm/NSIS/electron-builder，装不了打包器；
# 而安装要做的事只有复制、校验、快捷方式、注册表四项，PowerShell 足够而且可审计。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1 -Dir D:\Apps\Weave
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1 -DryRun
#
# 默认安装到 %LOCALAPPDATA%\Programs\Weave（用户目录，不需要管理员权限）。
# 已安装旧版本时会先备份旧目录，新版本校验通过后才删除备份；中途失败会回滚。

[CmdletBinding()]
param(
  # 安装目录。空表示 %LOCALAPPDATA%\Programs\Weave。
  [string]$Dir = '',

  # 桌面 / 开始菜单快捷方式。默认都创建；可用 -DesktopShortcut:$false 关掉其中一个。
  [switch]$DesktopShortcut = $true,
  [switch]$StartMenu = $true,

  # 不把安装目录加进用户 PATH（默认会加，方便命令行里直接敲 Weave）。
  [switch]$NoPath,

  # 只打印将要做的操作，不写任何文件/注册表。验收靠它断言「干跑不落盘」。
  [switch]$DryRun,

  # 以下是自动验收用的重定向钩子：把快捷方式和注册表项指到临时位置，
  # 避免测试污染真实桌面、开始菜单和 HKCU 卸载列表。正常安装不要传。
  [string]$ShortcutRoot = '',
  [string]$RegKeyName = 'Weave'
)

$ErrorActionPreference = 'Stop'
# 让重定向到文件/管道时中文不乱码（Windows PowerShell 5.1 默认按 ANSI 输出）。
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$product     = '__PRODUCT__'
$version     = '__VERSION__'
$publisher   = '__PUBLISHER__'
$entry       = '__ENTRY__'
$manifestName = '__MANIFEST__'

$scriptDir   = $PSScriptRoot
$payloadDir  = Join-Path $scriptDir 'payload'
$manifestPath = Join-Path $scriptDir $manifestName

function Write-Step([string]$message) { Write-Host ("  " + $message) }

# 清单是安装的唯一事实来源；脚本本身不硬编码文件列表，避免清单与脚本不同步。
if (-not (Test-Path -LiteralPath $manifestPath)) { throw "安装包不完整：缺少清单 $manifestName" }
if (-not (Test-Path -LiteralPath $payloadDir))  { throw "安装包不完整：缺少 payload 目录" }

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.product -ne $product) { throw "清单不属于 $product：$($manifest.product)" }
if ($manifest.version -ne $version) { throw "清单版本不一致：清单 $($manifest.version) / 脚本 $version" }
$files = @($manifest.files)
if ($files.Count -eq 0) { throw '清单里没有文件' }

# 空 Dir 表示默认位置。放在参数默认值里会让 PS 5.1 在绑定时就求值，行为更隐晦；
# 这里显式求值，-DryRun 打印时也能看到最终路径。
if ([string]::IsNullOrWhiteSpace($Dir)) { $Dir = Join-Path $env:LOCALAPPDATA 'Programs\Weave' }
$Dir = [System.IO.Path]::GetFullPath($Dir).TrimEnd([char]'\')

$regKeyPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $RegKeyName

$sizeMb = [math]::Round($manifest.totalBytes / 1MB, 1)

# 旧版本检测：目录存在或卸载注册表项存在都算。
$hadExisting = Test-Path -LiteralPath $Dir
$oldVersion = $null
if (Test-Path -LiteralPath $regKeyPath) {
  $oldVersion = (Get-ItemProperty -LiteralPath $regKeyPath -Name DisplayVersion -ErrorAction SilentlyContinue).DisplayVersion
}

Write-Host ""
Write-Host ("Weave {0} 安装程序" -f $version)
Write-Step ("安装目录 : {0}" -f $Dir)
Write-Step ("负载     : {0} 个文件，{1} MB" -f $files.Count, $sizeMb)
if ($hadExisting -or $oldVersion) {
  $what = if ($oldVersion) { "Weave $oldVersion" } else { '旧版本' }
  Write-Step ("检测到已安装的 {0}，将覆盖安装（旧目录先备份，成功后删除）" -f $what)
}
if ($manifest.fixture) {
  Write-Step ('注意：这是 fixture 测试负载，不是真实应用')
}

# 快捷方式路径。ShortcutRoot 仅测试用；正常安装走系统真实位置。
function Get-ShortcutTargets {
  if ($ShortcutRoot) {
    $desktopDir  = Join-Path $ShortcutRoot 'Desktop'
    $programsDir = Join-Path $ShortcutRoot 'StartMenu\Programs'
  } else {
    $desktopDir  = [Environment]::GetFolderPath('Desktop')
    $programsDir = [Environment]::GetFolderPath('Programs')
  }
  return @{
    Desktop   = Join-Path $desktopDir 'Weave.lnk'
    StartMenu = Join-Path (Join-Path $programsDir 'Weave') 'Weave.lnk'
  }
}

$shortcuts = Get-ShortcutTargets
$exePath = Join-Path $Dir $entry
$uninstallCmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{0}\Uninstall.ps1" -Dir "{0}"' -f $Dir

# -DryRun：在任何写操作之前整体打印计划并退出。
# 验收会断言 DryRun 之后目标目录、注册表项都不存在，所以这里绝不能顺手建目录。
if ($DryRun) {
  Write-Host ''
  Write-Host '[DRYRUN] 以下操作不会真正执行：'
  Write-Step ("[DRYRUN] 创建目录并复制 {0} 个文件到 {1}" -f $files.Count, $Dir)
  foreach ($file in ($files | Select-Object -First 5)) {
    Write-Step ("[DRYRUN]   {0}  ({1} bytes)" -f $file.path, $file.size)
  }
  if ($files.Count -gt 5) { Write-Step ("[DRYRUN]   ... 其余 {0} 个文件" -f ($files.Count - 5)) }
  Write-Step ('[DRYRUN] 每个文件先写 .tmp，校验 sha256 后再改名为正式文件')
  if ($DesktopShortcut) { Write-Step ("[DRYRUN] 创建桌面快捷方式 {0}" -f $shortcuts.Desktop) }
  if ($StartMenu)       { Write-Step ("[DRYRUN] 创建开始菜单快捷方式 {0}" -f $shortcuts.StartMenu) }
  Write-Step ("[DRYRUN] 写卸载注册表项 {0}" -f $regKeyPath)
  Write-Step ("[DRYRUN]   DisplayName    : {0} {1}" -f $product, $version)
  Write-Step ("[DRYRUN]   UninstallString: {0}" -f $uninstallCmd)
  if (-not $NoPath) { Write-Step ("[DRYRUN] 把 {0} 追加到 HKCU:\Environment 的 Path" -f $Dir) }
  Write-Step '[DRYRUN] 完成（未做任何修改）'
  exit 0
}

# 防呆：拒绝把安装目录设成盘根、用户目录这类「删了就出事」的位置。
$forbidden = @(
  [System.IO.Path]::GetPathRoot($Dir).TrimEnd([char]'\'),
  $env:USERPROFILE,
  $env:LOCALAPPDATA,
  $env:APPDATA,
  $scriptDir
)
foreach ($item in $forbidden) {
  if ($item -and ($Dir.TrimEnd([char]'\') -ieq $item.TrimEnd([char]'\'))) {
    throw "拒绝安装到 $Dir：这个目录范围太大，误删会损坏系统或用户数据。"
  }
}

function Get-UserPath {
  $value = (Get-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue).Path
  if ($null -eq $value) { return '' }
  return [string]$value
}

function Set-UserPath([string]$value) {
  if ([string]::IsNullOrWhiteSpace($value)) {
    Remove-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue
  } else {
    # Path 必须是 REG_EXPAND_SZ，否则 %USERPROFILE% 之类的变量不会展开。
    New-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -Value $value -PropertyType ExpandString -Force | Out-Null
  }
}

function Add-UserPathEntry([string]$entryDir) {
  $parts = @((Get-UserPath) -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  foreach ($part in $parts) {
    if ($part.TrimEnd([char]'\') -ieq $entryDir.TrimEnd([char]'\')) { return $false }
  }
  Set-UserPath ((@($parts) + $entryDir) -join ';')
  return $true
}

function New-Shortcut([string]$lnkPath) {
  $parent = Split-Path -Parent $lnkPath
  if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  $shell = New-Object -ComObject WScript.Shell
  try {
    $lnk = $shell.CreateShortcut($lnkPath)
    $lnk.TargetPath = $exePath
    $lnk.WorkingDirectory = $Dir
    $lnk.IconLocation = ($exePath + ',0')
    $lnk.Description = "$product $version"
    $lnk.Save()
  } finally {
    [System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) | Out-Null
  }
}

# 备份旧目录：覆盖安装时先把旧目录挪走，新版本成功后才删。
# 这样即使新版本复制到一半失败，也能把旧版本原样还回来，不会两头落空。
$backupDir = $Dir + '.weave-old'
if ($hadExisting) {
  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }
  Move-Item -LiteralPath $Dir -Destination $backupDir -Force
}

$registryFromThisRun = $false
$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
try {
  Write-Host ''
  Write-Step '开始复制并校验文件…'
  New-Item -ItemType Directory -Path $Dir -Force | Out-Null

  $index = 0
  foreach ($file in $files) {
    $index += 1
    $relative = [string]$file.path
    $source = Join-Path $payloadDir ($relative -replace '/', '\')
    $target = Join-Path $Dir ($relative -replace '/', '\')

    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "安装包不完整：缺少 $relative" }

    $sourceHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
    if ($sourceHash -ne ([string]$file.sha256).ToUpperInvariant()) {
      throw "安装包校验失败：$relative 的 sha256 与清单不一致（安装包损坏或被改动），已中止。"
    }

    $parent = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }

    # 先写 .tmp 再改名：任何时刻目标文件名要么不存在，要么已是完整文件，
    # 不会留下「看起来装好了、其实只写了一半」的 exe。
    $tmp = $target + '.tmp'
    Copy-Item -LiteralPath $source -Destination $tmp -Force
    if ((Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash -ne $sourceHash) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
      throw "复制后校验失败：$relative（磁盘可能有问题），已中止。"
    }
    Move-Item -LiteralPath $tmp -Destination $target -Force

    if (($index % 20) -eq 0 -or $index -eq $files.Count) {
      Write-Step ("已复制 {0}/{1} 个文件" -f $index, $files.Count)
    }
  }

  # 卸载脚本和清单装进程序目录：这样即使安装包目录被删，控制面板里仍能卸载。
  Copy-Item -LiteralPath (Join-Path $scriptDir 'Uninstall.ps1') -Destination (Join-Path $Dir 'Uninstall.ps1') -Force
  Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $Dir $manifestName) -Force
  $setupReadme = Join-Path $scriptDir 'README.txt'
  if (Test-Path -LiteralPath $setupReadme) { Copy-Item -LiteralPath $setupReadme -Destination (Join-Path $Dir 'README.txt') -Force }

  $record = [ordered]@{
    product     = $product
    version     = $version
    installedAt = (Get-Date).ToString('o')
    installDir  = $Dir
    fileCount   = $files.Count
    totalBytes  = $manifest.totalBytes
    manifest    = $manifestName
  }
  $record | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Dir 'install.json') -Encoding UTF8

  if ($DesktopShortcut) {
    New-Shortcut $shortcuts.Desktop
    Write-Step ("已创建桌面快捷方式 {0}" -f $shortcuts.Desktop)
  }
  if ($StartMenu) {
    New-Shortcut $shortcuts.StartMenu
    Write-Step ("已创建开始菜单快捷方式 {0}" -f $shortcuts.StartMenu)
  }

  # 卸载列表项：让「设置 → 应用」里能看到并卸载它。全部写在 HKCU，不需要管理员。
  New-Item -Path $regKeyPath -Force | Out-Null
  $registryFromThisRun = -not $hadExisting
  Set-ItemProperty -LiteralPath $regKeyPath -Name DisplayName     -Value ("{0} {1}" -f $product, $version)
  Set-ItemProperty -LiteralPath $regKeyPath -Name DisplayVersion  -Value $version
  Set-ItemProperty -LiteralPath $regKeyPath -Name Publisher       -Value $publisher
  Set-ItemProperty -LiteralPath $regKeyPath -Name InstallLocation -Value $Dir
  Set-ItemProperty -LiteralPath $regKeyPath -Name DisplayIcon     -Value ($exePath + ',0')
  Set-ItemProperty -LiteralPath $regKeyPath -Name UninstallString -Value $uninstallCmd
  Set-ItemProperty -LiteralPath $regKeyPath -Name QuietUninstallString -Value $uninstallCmd
  Set-ItemProperty -LiteralPath $regKeyPath -Name InstallDate     -Value (Get-Date -Format 'yyyyMMdd')
  New-ItemProperty -LiteralPath $regKeyPath -Name NoModify      -Value 1 -PropertyType DWord -Force | Out-Null
  New-ItemProperty -LiteralPath $regKeyPath -Name NoRepair      -Value 1 -PropertyType DWord -Force | Out-Null
  New-ItemProperty -LiteralPath $regKeyPath -Name EstimatedSize -Value ([int]([math]::Ceiling($manifest.totalBytes / 1KB))) -PropertyType DWord -Force | Out-Null
  Write-Step ("已写入卸载注册表项 {0}" -f $regKeyPath)

  if (-not $NoPath) {
    if (Add-UserPathEntry $Dir) {
      Write-Step ("已把 {0} 加入用户 PATH（新开的终端才会生效）" -f $Dir)
    } else {
      Write-Step '用户 PATH 里已有该目录，跳过'
    }
  }

  # 新版本完全就绪后才删除旧版本备份。
  if (Test-Path -LiteralPath $backupDir) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
  }

  $stopwatch.Stop()
  Write-Host ''
  Write-Host ("安装完成：{0}" -f $Dir) -ForegroundColor Green
  Write-Step ("耗时 {0:N1} 秒。双击桌面快捷方式或运行 {1} 启动。" -f $stopwatch.Elapsed.TotalSeconds, $exePath)
  Write-Step '用户数据（插件、规则、抓取产物）在 %USERPROFILE%\Documents\Weave，安装/卸载都不会删除。'
  exit 0
} catch {
  # 失败清理：删掉半成品、回滚旧版本备份、清掉本轮新写的注册表项。
  Write-Host ''
  Write-Host ("安装失败：" + $_.Exception.Message) -ForegroundColor Red
  if (Test-Path -LiteralPath $Dir) { Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $backupDir) { Move-Item -LiteralPath $backupDir -Destination $Dir -Force -ErrorAction SilentlyContinue }
  if ($registryFromThisRun -and (Test-Path -LiteralPath $regKeyPath)) {
    Remove-Item -LiteralPath $regKeyPath -Recurse -Force -ErrorAction SilentlyContinue
  }
  exit 1
}
`

writePowerShell(path.join(outDir, 'Install.ps1'), fillTemplate(installScript))

/* --------------------------------------------------------------------------
 * 4. 卸载脚本
 * ------------------------------------------------------------------------ */

const uninstallScript = String.raw`# Weave 卸载脚本（纯 PowerShell，零外部依赖）
#
# 为什么单独一个脚本：注册表里的 UninstallString 要能指向一个可执行命令；
# 脚本随应用一起装进程序目录，安装包目录丢了也能卸载。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\Uninstall.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\Uninstall.ps1 -Dir D:\Apps\Weave
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\Uninstall.ps1 -DryRun
#
# 重要：不删用户数据。%USERPROFILE%\Documents\Weave（插件、规则、抓取产物、审计日志）
# 属于用户而不是程序，卸载后重新安装应当还能看到它们，所以这里只做提示，绝不删除。

[CmdletBinding()]
param(
  [string]$Dir = '',
  [switch]$DryRun,
  # 与 Install.ps1 相同的测试钩子：验收时把快捷方式/注册表指向临时位置。
  [string]$ShortcutRoot = '',
  [string]$RegKeyName = 'Weave'
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$product = '__PRODUCT__'
$version = '__VERSION__'

if ([string]::IsNullOrWhiteSpace($Dir)) { $Dir = Join-Path $env:LOCALAPPDATA 'Programs\Weave' }
$Dir = [System.IO.Path]::GetFullPath($Dir).TrimEnd([char]'\')

$regKeyPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $RegKeyName
$userDataDir = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Weave'

function Write-Step([string]$message) { Write-Host ("  " + $message) }

# 快捷方式路径：与安装时保持一致，否则会留下指向已删目录的僵尸快捷方式。
if ($ShortcutRoot) {
  $desktopDir  = Join-Path $ShortcutRoot 'Desktop'
  $programsDir = Join-Path $ShortcutRoot 'StartMenu\Programs'
} else {
  $desktopDir  = [Environment]::GetFolderPath('Desktop')
  $programsDir = [Environment]::GetFolderPath('Programs')
}
$desktopLnk   = Join-Path $desktopDir 'Weave.lnk'
$startMenuDir = Join-Path $programsDir 'Weave'
$startMenuLnk = Join-Path $startMenuDir 'Weave.lnk'

Write-Host ""
Write-Host ("Weave {0} 卸载程序" -f $version)
Write-Step ("程序目录 : {0}" -f $Dir)
Write-Step ("用户数据 : {0}（保留，不删除）" -f $userDataDir)

if ($DryRun) {
  Write-Host ''
  Write-Host '[DRYRUN] 以下操作不会真正执行：'
  Write-Step ("[DRYRUN] 删除快捷方式 {0}" -f $desktopLnk)
  Write-Step ("[DRYRUN] 删除快捷方式 {0}" -f $startMenuLnk)
  Write-Step ("[DRYRUN] 删除卸载注册表项 {0}" -f $regKeyPath)
  Write-Step ("[DRYRUN] 从用户 PATH 移除 {0}" -f $Dir)
  Write-Step ("[DRYRUN] 递归删除程序目录 {0}" -f $Dir)
  Write-Step ("[DRYRUN] 保留用户数据 {0}" -f $userDataDir)
  Write-Step '[DRYRUN] 完成（未做任何修改）'
  exit 0
}

# 防呆：绝不递归删除盘根 / 用户目录（脚本被误传 -Dir 时兜底）。
$forbidden = @(
  [System.IO.Path]::GetPathRoot($Dir).TrimEnd([char]'\'),
  $env:USERPROFILE,
  $env:LOCALAPPDATA,
  $env:APPDATA,
  $env:USERPROFILE + '\Documents'
)
foreach ($item in $forbidden) {
  if ($item -and ($Dir.TrimEnd([char]'\') -ieq $item.TrimEnd([char]'\'))) {
    throw "拒绝删除 $Dir：这个目录范围太大，卸载脚本不会动它。"
  }
}

function Get-UserPath {
  $value = (Get-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue).Path
  if ($null -eq $value) { return '' }
  return [string]$value
}

function Remove-UserPathEntry([string]$entryDir) {
  $parts = @((Get-UserPath) -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  $kept = @($parts | Where-Object { -not ($_.TrimEnd([char]'\') -ieq $entryDir.TrimEnd([char]'\')) })
  if ($kept.Count -eq $parts.Count) { return $false }
  # 保持 REG_EXPAND_SZ；剩余为空时把 Path 值整体删掉，恢复「本来没有 Path」的状态。
  if ($kept.Count -eq 0) {
    Remove-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue
  } else {
    New-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -Value ($kept -join ';') -PropertyType ExpandString -Force | Out-Null
  }
  return $true
}

Write-Host ''
Write-Step '清理快捷方式…'
foreach ($lnk in @($desktopLnk, $startMenuLnk)) {
  if (Test-Path -LiteralPath $lnk) {
    Remove-Item -LiteralPath $lnk -Force
    Write-Step ("已删除 {0}" -f $lnk)
  }
}
# 开始菜单里 Weave 独占一个目录，空了就一起删掉，不留下空文件夹。
if (Test-Path -LiteralPath $startMenuDir) {
  $remaining = @(Get-ChildItem -LiteralPath $startMenuDir -Force -ErrorAction SilentlyContinue)
  if ($remaining.Count -eq 0) { Remove-Item -LiteralPath $startMenuDir -Force -ErrorAction SilentlyContinue }
}

Write-Step '清理卸载注册表项…'
if (Test-Path -LiteralPath $regKeyPath) {
  Remove-Item -LiteralPath $regKeyPath -Recurse -Force
  Write-Step ("已删除 {0}" -f $regKeyPath)
}

Write-Step '清理用户 PATH…'
if (Remove-UserPathEntry $Dir) { Write-Step ("已从 PATH 移除 {0}" -f $Dir) }

Write-Step '删除程序目录…'
if (Test-Path -LiteralPath $Dir) {
  # 应用可能正在运行，exe/dll 会被锁住。重试几次给用户关掉的机会，
  # 而不是假装卸载成功、留下一半文件。
  $removed = $false
  for ($attempt = 1; $attempt -le 3; $attempt += 1) {
    try {
      Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction Stop
      $removed = $true
      break
    } catch {
      if ($attempt -lt 3) {
        Write-Step ("目录被占用（第 {0} 次），1 秒后重试；请先退出 Weave。{1}" -f $attempt, $_.Exception.Message)
        Start-Sleep -Milliseconds 1000
      }
    }
  }
  if (-not $removed) {
    throw "无法删除 $Dir（可能 Weave 正在运行）。请退出 Weave 后重新运行本脚本。"
  }
  Write-Step ("已删除 {0}" -f $Dir)
} else {
  Write-Step '程序目录不存在，跳过'
}

Write-Host ''
Write-Host '卸载完成。' -ForegroundColor Green
if (Test-Path -LiteralPath $userDataDir) {
  Write-Host ("用户数据已保留：{0}" -f $userDataDir) -ForegroundColor Yellow
  Write-Step '插件、规则、抓取产物和审计日志都在这里；如需彻底清理，请手动删除该目录。'
} else {
  Write-Step ("用户数据目录不存在（{0}），无需保留。" -f $userDataDir)
}
exit 0
`

writePowerShell(path.join(outDir, 'Uninstall.ps1'), fillTemplate(uninstallScript))

/* --------------------------------------------------------------------------
 * 5. 给用户看的 README
 * ------------------------------------------------------------------------ */

const readme = String.raw`Weave ${version} 安装包
=====================

这是一个纯 PowerShell 安装包：没有 .exe 安装器，也没有第三方打包工具，
所以安装过程完全可读、可审计。

安装（不需要管理员权限）
------------------------
在本目录打开 PowerShell，执行：

    powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1

默认安装到 %LOCALAPPDATA%\Programs\Weave，并创建桌面/开始菜单快捷方式。

常用参数：
    -Dir "D:\Apps\Weave"        换安装目录
    -DesktopShortcut:$false     不建桌面快捷方式
    -StartMenu:$false           不建开始菜单快捷方式
    -NoPath                     不把安装目录加进用户 PATH
    -DryRun                     只打印计划，不写盘（推荐先跑一次看看）

安装器做了什么：
  1. 按 manifest 里每个文件的 sha256 校验安装包（损坏或被改过就中止并清理）；
  2. 逐文件先写 .tmp、校验后再改名，避免留下写了一半的文件；
  3. 创建快捷方式；
  4. 在 HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Weave 写卸载项，
     「设置 → 应用」里能看到 Weave 并卸载；
  5. 默认把安装目录加入用户 PATH（新开终端生效）。

为什么可能需要先解锁文件：
  Install.ps1 是本包的一部分，从网上下载的 zip 可能带「阻止」标记。
  在文件属性里点「解除锁定」，或执行：
    Get-ChildItem -Recurse | Unblock-File

卸载
----
任选其一：
  * 设置 → 应用 → 已安装的应用 → Weave → 卸载
  * 或运行安装目录里的 Uninstall.ps1：
        powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Programs\Weave\Uninstall.ps1"

卸载会删除程序目录、快捷方式、卸载注册表项和 PATH 条目。
用户数据（%USERPROFILE%\Documents\Weave：插件、规则、抓取产物、审计日志）不会被删除。

限制（说明比假装没有好）
------------------------
  * 不含自动更新：本版本需要手动下载新安装包覆盖安装。
  * 未做代码签名：首次运行可能被 SmartScreen 提示，选择「仍要运行」。
  * PATH 修改没有广播 WM_SETTINGCHANGE：已打开的终端不会立刻看到，新开终端即可。
  * 安装包体积等于便携版（Electron 运行时占大头，约 360 MB）。
  * 卸载时若 Weave 正在运行，删除可能被占用；脚本会提示先退出后重试。
`

fs.writeFileSync(path.join(outDir, 'README.txt'), readme.replace(/\r?\n/g, '\r\n'), 'utf8')

/* --------------------------------------------------------------------------
 * 6. 报告
 * ------------------------------------------------------------------------ */

const expected = ['Install.ps1', 'Uninstall.ps1', 'README.txt', MANIFEST_NAME]
const missing = expected.filter((name) => !fs.existsSync(path.join(outDir, name)))
if (missing.length) {
  console.error(`生成失败，缺少：${missing.join(', ')}`)
  process.exit(1)
}

console.log('')
log(`version    ${version}`)
log(`mode       ${options.fake ? 'fixture（测试负载，不复制真实便携包）' : 'real'}`)
log(`setup 目录 ${outDir}`)
log(`负载       ${entries.length} 个文件，${(totalBytes / 1024 / 1024).toFixed(1)} MB`)
log(`文件       ${expected.join(', ')}`)
log(`安装到     %LOCALAPPDATA%\\Programs\\Weave（可用 -Dir 改）`)
log(`校验       ${MANIFEST_NAME} 里的 sha256 是安装时唯一信任源`)
if (options.fake) log('提示       fixture 产物只用于 verify-installer.mjs，不要拿去分发')
log('完成')
