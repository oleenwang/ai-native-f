#!/usr/bin/env node
// M8 验收：PowerShell 安装器。
//
// 为什么用 fixture 而不是真包：
//   真实便携版有 358 MB（Electron 运行时占大头），每次验收都复制一遍会让验证
//   从「秒级」变成「分钟级」，而且测的东西完全一样。所以先让 make-installer 用
//   --fake 生成一个结构相同、内容几百字节的安装包，再用真 PowerShell 对它做
//   完整安装/卸载/损坏检测。fixture 的 manifest -> payload -> Install.ps1 数据流
//   与真实包完全一致，唯一区别是文件大小。
//
// 覆盖的断言（对应 task-36）：
//   1. make-installer 产出 4 个文件
//   2. manifest 的 sha256 与真实文件一致；改一个字节就不一致
//   3. Install.ps1 -DryRun 不写盘（目录/注册表/快捷方式/PATH 都不动）
//   4. Install.ps1 静态包含注册表项与快捷方式创建
//   5. Uninstall.ps1 静态包含「不删 Documents\Weave」的明确语义
//   6. 真实安装到临时目录：文件到位 + 注册表项存在 + 快捷方式存在
//   7. 卸载：清理干净（目录/注册表/快捷方式/PATH），用户数据仍在
//   8. 损坏安装包：安装中止并清理，不留半成品
//
// 安全说明：
//   - 安装目标、快捷方式、注册表项全部用测试钩子重定向到 tmp/ 和
//     Uninstall\WeaveVerify-<pid>，不碰真实桌面、开始菜单和 Weave 卸载项。
//   - 唯一动到真实环境的是用户 PATH（这是安装器默认行为，必须一起验）：
//     开始时记下原值，结束时无论成败都还原。
//   - 用户数据只创建/删除本脚本自己的 marker 文件，不删目录里任何既有内容。

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const repoRoot = path.resolve(weaveRoot, '..')

const pkg = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'package.json'), 'utf8'))
const version = pkg.version ?? '0.0.0'
const manifestName = `${version}-manifest.json`

const makeInstaller = path.join(here, 'make-installer.mjs')
const tmpRoot = path.join(repoRoot, 'tmp', 'verify-installer')
const setupDir = path.join(tmpRoot, 'setup')
const corruptDir = path.join(tmpRoot, 'setup-corrupt')
const targetDir = path.join(tmpRoot, 'installed')
const corruptTarget = path.join(tmpRoot, 'installed-corrupt')
const shortcutRoot = path.join(tmpRoot, 'shortcuts')
const corruptShortcutRoot = path.join(tmpRoot, 'shortcuts-corrupt')
// 用进程号让注册表项唯一，避免并发验收互相覆盖。
const regKey = `WeaveVerify-${process.pid}`
const corruptRegKey = `${regKey}-corrupt`

// 优先用 PATH 上的 powershell.exe：Windows 自带，不需要 pwsh 7。
// 有的机器把 Windows PowerShell 改名或只装了 pwsh，可用环境变量覆盖。
const PS = process.env.WEAVE_POWERSHELL ?? 'powershell.exe'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function exists(...parts) {
  return fs.existsSync(path.join(...parts))
}

/** 把 Node 字符串安全塞进 PowerShell 单引号字符串。 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/** 执行一个临时 .ps1（写 BOM，和产品脚本一样的编码约定）。 */
function runPowerShellCode(tag, code) {
  const file = path.join(tmpRoot, `.probe-${tag}.ps1`)
  fs.writeFileSync(file, '\uFEFF' + code.replace(/\r?\n/g, '\r\n'), 'utf8')
  return runPowerShellFile(file)
}

function runPowerShellFile(script, args = [], { allowFailure = false } = {}) {
  const child = spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  })
  if (child.error) throw child.error
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`
  if (!allowFailure && child.status !== 0) {
    console.error(`\n[debug] ${path.basename(script)} 退出码 ${child.status}`)
    console.error(output.trim())
  }
  return { status: child.status, output, stdout: child.stdout ?? '', stderr: child.stderr ?? '' }
}

/** 读取 HKCU 用户 Path（不存在时返回空串）。 */
function readUserPath() {
  const run = runPowerShellCode(
    'path',
    "[Console]::Out.Write([string]((Get-ItemProperty -LiteralPath 'HKCU:\\Environment' -Name Path -ErrorAction SilentlyContinue).Path))",
  )
  return run.stdout.replace(/\r?\n$/, '')
}

function pathParts(value) {
  return String(value ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
}

/** 查询安装状态：注册表项、快捷方式目标、文档目录。一次 PowerShell 调用拿齐。 */
function probeRegistryAndShortcuts(key, shortcuts) {
  const desktopLnk = psQuote(path.join(shortcuts, 'Desktop', 'Weave.lnk'))
  const startMenuLnk = psQuote(path.join(shortcuts, 'StartMenu', 'Programs', 'Weave', 'Weave.lnk'))
  // 普通模板字符串会把 \\ 变成 \，正好拼出 PS 的注册表路径。
  const code = `
$regPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${key}'
$out = [ordered]@{}
$out.registryExists = Test-Path -LiteralPath $regPath
$props = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue
$out.displayName     = if ($props) { [string]$props.DisplayName } else { '' }
$out.displayVersion  = if ($props) { [string]$props.DisplayVersion } else { '' }
$out.installLocation = if ($props) { [string]$props.InstallLocation } else { '' }
$out.uninstallString = if ($props) { [string]$props.UninstallString } else { '' }
$out.documents = [Environment]::GetFolderPath('MyDocuments')
$out.lnkTargets = @()
$shell = New-Object -ComObject WScript.Shell
foreach ($lnk in @(${desktopLnk}, ${startMenuLnk})) {
  if (Test-Path -LiteralPath $lnk) {
    try { $out.lnkTargets += [string]$shell.CreateShortcut($lnk).TargetPath } catch { $out.lnkTargets += '' }
  }
}
[System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) | Out-Null
$out | ConvertTo-Json -Depth 4
`
  const run = runPowerShellCode('state', code)
  if (run.status !== 0) throw new Error(`查询安装状态失败：${run.output}`)
  const json = run.stdout.replace(/^\uFEFF/, '').trim()
  return JSON.parse(json)
}

/** 收集目录下所有文件（posix 相对路径）。 */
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

function samePathSet(left, right) {
  const normalize = (value) => pathParts(value).map((part) => part.replace(/[/\\]+$/, '').toLowerCase()).sort()
  const a = normalize(left)
  const b = normalize(right)
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/** PATH 条目比较要忽略大小写和末尾分隔符（Windows 路径不区分大小写）。 */
function pathListIncludes(value, dir) {
  const needle = dir.replace(/[/\\]+$/, '').toLowerCase()
  return pathParts(value).some((part) => part.replace(/[/\\]+$/, '').toLowerCase() === needle)
}

function dirSize(dir) {
  return collectFiles(dir).reduce((sum, file) => sum + fs.statSync(file.full).size, 0)
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('verify-installer 只在 Windows 上运行（要真跑 PowerShell 安装器）。')
    process.exit(1)
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true })
  fs.mkdirSync(tmpRoot, { recursive: true })

  // 先记下用户 PATH 原值，任何情况下都要还原，避免验收污染开发者环境。
  const originalPath = readUserPath()
  const originalPathParts = pathParts(originalPath)
  let markerPath = null
  let markerPreexisting = false

  try {
    /* ----------------------------------------------------------------
     * 1. 生成 fixture 安装包（4 个控制文件 + payload/）
     * -------------------------------------------------------------- */
    const build = spawnSync(process.execPath, [makeInstaller, '--fake', '--out', setupDir], {
      encoding: 'utf8',
      timeout: 120000,
    })
    check('make-installer --fake 成功生成安装包', build.status === 0, (build.stderr ?? '').trim().slice(0, 200))

    check('产物包含 Install.ps1', exists(setupDir, 'Install.ps1'))
    check('产物包含 Uninstall.ps1', exists(setupDir, 'Uninstall.ps1'))
    check('产物包含 README.txt', exists(setupDir, 'README.txt'))
    check('产物包含 <version>-manifest.json', exists(setupDir, manifestName), manifestName)

    if (!exists(setupDir, manifestName)) throw new Error('manifest 没生成，后续断言无法继续')
    const manifest = JSON.parse(readText(path.join(setupDir, manifestName)))

    /* ----------------------------------------------------------------
     * 2. manifest 与真实负载一致（sha256 是安装时唯一信任源）
     * -------------------------------------------------------------- */
    check('manifest schema 正确', manifest.schema === 'weave-installer-manifest/1', String(manifest.schema))
    check('manifest 版本与 package.json 一致', manifest.version === version, `${manifest.version}`)
    check('manifest 声明入口 Weave.exe', manifest.entry === 'Weave.exe', String(manifest.entry))
    check('manifest 标记 fixture（未复制 358 MB 真包）', manifest.fixture === true, String(manifest.fixture))

    const payloadFiles = collectFiles(path.join(setupDir, 'payload'))
    const payloadRelative = payloadFiles.map((file) => file.relative).sort()
    const manifestRelative = (manifest.files ?? []).map((file) => file.path).sort()
    check(
      'manifest 文件清单与实际 payload 完全一致',
      manifest.fileCount === payloadFiles.length &&
        payloadRelative.length === manifestRelative.length &&
        payloadRelative.every((item, index) => item === manifestRelative[index]),
      `manifest=${manifest.fileCount} / payload=${payloadFiles.length}`,
    )

    const hashMismatches = []
    for (const entry of manifest.files ?? []) {
      const file = path.join(setupDir, 'payload', ...entry.path.split('/'))
      if (!fs.existsSync(file)) {
        hashMismatches.push(`${entry.path}:missing`)
        continue
      }
      if (fs.statSync(file).size !== entry.size) hashMismatches.push(`${entry.path}:size`)
      if (sha256File(file) !== entry.sha256) hashMismatches.push(`${entry.path}:sha256`)
    }
    check('manifest 中每个文件的 size 与 sha256 都与负载一致', hashMismatches.length === 0, hashMismatches.slice(0, 3).join(', ') || 'ok')

    // Node 侧先验一次「改一个字节就失配」，这样即使 Install.ps1 的校验逻辑被改坏，
    // 也能证明测试本身是有效的。
    const tamperSource = path.join(setupDir, 'payload', 'Weave.exe')
    const tamperCopy = path.join(tmpRoot, 'tampered-Weave.exe')
    const bytes = Buffer.from(fs.readFileSync(tamperSource))
    bytes[0] = bytes[0] ^ 0xff
    fs.writeFileSync(tamperCopy, bytes)
    const tamperedHash = sha256File(tamperCopy)
    const expectedHash = (manifest.files ?? []).find((entry) => entry.path === 'Weave.exe')?.sha256
    check('改一个字节后 sha256 与清单不一致', Boolean(expectedHash) && tamperedHash !== expectedHash, `${tamperedHash.slice(0, 12)}… vs ${String(expectedHash).slice(0, 12)}…`)

    /* ----------------------------------------------------------------
     * 3. 静态检查：Install.ps1 的关键实现不能丢
     * -------------------------------------------------------------- */
    const installText = readText(path.join(setupDir, 'Install.ps1'))
    const uninstallText = readText(path.join(setupDir, 'Uninstall.ps1'))

    check('Install.ps1 写 HKCU 卸载注册表项', /HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall/.test(installText))
    check('Install.ps1 用 WScript.Shell 创建快捷方式', /WScript\.Shell/.test(installText))
    check(
      'Install.ps1 注册表值含 DisplayName/DisplayVersion/UninstallString',
      /DisplayName/.test(installText) && /DisplayVersion/.test(installText) && /UninstallString/.test(installText),
    )
    check('Install.ps1 按 manifest 校验 Get-FileHash SHA256', /Get-FileHash/.test(installText) && /-Algorithm\s+SHA256/.test(installText))
    check('Install.ps1 先写 .tmp 再改名，避免半成品', /\.tmp/.test(installText) && /Move-Item/.test(installText))
    check('Install.ps1 提供 -DryRun 开关', /\[switch\]\$DryRun/.test(installText))
    check('Install.ps1 默认装到 LOCALAPPDATA\\Programs\\Weave', /LOCALAPPDATA.*Programs\\Weave|Programs\\\\Weave/.test(installText))
    check('Install.ps1 支持 -NoPath 且默认写用户 PATH', /\[switch\]\$NoPath/.test(installText) && /HKCU:\\Environment/.test(installText))

    check(
      'Uninstall.ps1 明确保留 Documents\\Weave 用户数据',
      /Documents/.test(uninstallText) && /不删除|保留/.test(uninstallText) && /Weave/.test(uninstallText),
    )
    // 反向断言：卸载脚本里不能有任何删除 userDataDir 的语句。
    check(
      'Uninstall.ps1 没有删除用户数据的 Remove-Item',
      !/Remove-Item[^\r\n]*\$userDataDir/i.test(uninstallText),
    )
    check('Uninstall.ps1 清注册表项与 PATH 条目', /Uninstall/.test(uninstallText) && /Remove-ItemProperty[^\r\n]*Path|New-ItemProperty[^\r\n]*Path/.test(uninstallText))
    check('Uninstall.ps1 支持 -DryRun', /\[switch\]\$DryRun/.test(uninstallText))

    /* ----------------------------------------------------------------
     * 4. -DryRun：打印计划但不落盘
     * -------------------------------------------------------------- */
    const dryRun = runPowerShellFile(
      path.join(setupDir, 'Install.ps1'),
      ['-Dir', targetDir, '-RegKeyName', regKey, '-ShortcutRoot', shortcutRoot, '-DryRun'],
    )
    check('Install.ps1 -DryRun 退出码 0', dryRun.status === 0, `exit=${dryRun.status}`)
    check('DryRun 输出包含 [DRYRUN] 计划', dryRun.output.includes('[DRYRUN]'))
    check('DryRun 不创建安装目录', !fs.existsSync(targetDir))
    check('DryRun 不创建快捷方式目录', !fs.existsSync(shortcutRoot))
    check(
      'DryRun 不写注册表项',
      !probeRegistryAndShortcuts(regKey, shortcutRoot).registryExists,
    )
    check('DryRun 不改用户 PATH', readUserPath() === originalPath)

    /* ----------------------------------------------------------------
     * 5. 损坏安装包：中止 + 清理
     * -------------------------------------------------------------- */
    fs.cpSync(setupDir, corruptDir, { recursive: true })
    const corruptFile = path.join(corruptDir, 'payload', 'resources', 'app', 'package.json')
    const corruptBytes = Buffer.from(fs.readFileSync(corruptFile))
    corruptBytes[corruptBytes.length - 1] = corruptBytes[corruptBytes.length - 1] ^ 0xff
    fs.writeFileSync(corruptFile, corruptBytes)

    const corruptRun = runPowerShellFile(
      path.join(corruptDir, 'Install.ps1'),
      ['-Dir', corruptTarget, '-RegKeyName', corruptRegKey, '-ShortcutRoot', corruptShortcutRoot, '-NoPath'],
      { allowFailure: true },
    )
    check('损坏安装包：安装被拒绝（非 0 退出）', corruptRun.status !== 0, `exit=${corruptRun.status}`)
    check('损坏安装包：输出指明 sha256 校验失败', /sha256/i.test(corruptRun.output))
    check('损坏安装包：目标目录已清理', !fs.existsSync(corruptTarget))
    check('损坏安装包：未留下注册表项', !probeRegistryAndShortcuts(corruptRegKey, corruptShortcutRoot).registryExists)

    /* ----------------------------------------------------------------
     * 6. 真安装（fixture 负载，装到临时目录）
     * -------------------------------------------------------------- */
    // 在真实「文档」目录下放一个 marker：安装/卸载都不该碰它。
    const probeBeforeInstall = probeRegistryAndShortcuts(regKey, shortcutRoot)
    const documentsDir = probeBeforeInstall.documents
    const userDataDir = path.join(documentsDir, 'Weave')
    fs.mkdirSync(userDataDir, { recursive: true })
    markerPath = path.join(userDataDir, `verify-installer-marker-${process.pid}.txt`)
    markerPreexisting = fs.existsSync(markerPath)
    fs.writeFileSync(markerPath, 'user data must survive install and uninstall\n', 'utf8')

    const install = runPowerShellFile(path.join(setupDir, 'Install.ps1'), [
      '-Dir',
      targetDir,
      '-RegKeyName',
      regKey,
      '-ShortcutRoot',
      shortcutRoot,
    ])
    check('fixture 安装退出码 0', install.status === 0, `exit=${install.status}`)
    check('Weave.exe 安装到位', exists(targetDir, 'Weave.exe'))
    check('resources/app/package.json 安装到位', exists(targetDir, 'resources', 'app', 'package.json'))
    check('Uninstall.ps1 随应用装进程序目录', exists(targetDir, 'Uninstall.ps1'))
    let installRecord = null
    try {
      installRecord = JSON.parse(readText(path.join(targetDir, 'install.json')))
    } catch {
      /* 下面断言会报 */
    }
    check(
      'install.json 记录版本与文件数',
      Boolean(installRecord) && installRecord.version === version && installRecord.fileCount === payloadFiles.length,
      installRecord ? `${installRecord.version}/${installRecord.fileCount}` : 'missing',
    )

    const afterInstall = probeRegistryAndShortcuts(regKey, shortcutRoot)
    check('卸载注册表项已写入 HKCU', afterInstall.registryExists === true)
    check(
      'DisplayName / DisplayVersion 正确',
      afterInstall.displayName === `Weave ${version}` && afterInstall.displayVersion === version,
      `${afterInstall.displayName} / ${afterInstall.displayVersion}`,
    )
    check('InstallLocation 指向目标目录', afterInstall.installLocation === targetDir, afterInstall.installLocation)
    check('UninstallString 指向 Uninstall.ps1', /Uninstall\.ps1/.test(afterInstall.uninstallString), afterInstall.uninstallString.slice(0, 80))
    check('桌面快捷方式已创建', exists(shortcutRoot, 'Desktop', 'Weave.lnk'))
    check('开始菜单快捷方式已创建', exists(shortcutRoot, 'StartMenu', 'Programs', 'Weave', 'Weave.lnk'))
    check(
      '快捷方式目标指向安装目录的 Weave.exe',
      afterInstall.lnkTargets.includes(path.join(targetDir, 'Weave.exe')),
      afterInstall.lnkTargets.join(' | '),
    )
    check('安装把安装目录加入用户 PATH', pathListIncludes(readUserPath(), targetDir))
    check('安装没有动用户数据 marker', fs.existsSync(markerPath))
    check('安装未留下 .weave-old 备份', !fs.existsSync(targetDir + '.weave-old'))

    // 覆盖安装：旧版本文件应被清掉，PATH 不能重复追加。
    fs.writeFileSync(path.join(targetDir, 'stale-from-old-version.txt'), 'old\n', 'utf8')
    const upgrade = runPowerShellFile(path.join(setupDir, 'Install.ps1'), [
      '-Dir',
      targetDir,
      '-RegKeyName',
      regKey,
      '-ShortcutRoot',
      shortcutRoot,
    ])
    check('已安装旧版本时可覆盖安装', upgrade.status === 0, `exit=${upgrade.status}`)
    check('覆盖安装清掉了旧版本残留文件', !exists(targetDir, 'stale-from-old-version.txt'))
    check('覆盖安装没有遗留备份目录', !fs.existsSync(targetDir + '.weave-old'))
    check('重复安装不会把 PATH 加两次', pathParts(readUserPath()).filter((part) => part.replace(/[/\\]+$/, '').toLowerCase() === targetDir.toLowerCase()).length === 1)
    const afterUpgrade = probeRegistryAndShortcuts(regKey, shortcutRoot)
    check('覆盖安装后注册表项仍有效', afterUpgrade.registryExists && afterUpgrade.displayVersion === version)

    /* ----------------------------------------------------------------
     * 7. 卸载：清理干净，用户数据仍在
     * -------------------------------------------------------------- */
    const uninstall = runPowerShellFile(
      path.join(targetDir, 'Uninstall.ps1'),
      ['-Dir', targetDir, '-RegKeyName', regKey, '-ShortcutRoot', shortcutRoot],
      { allowFailure: true },
    )
    check('卸载退出码 0', uninstall.status === 0, `exit=${uninstall.status}`)
    check('程序目录已删除', !fs.existsSync(targetDir))
    const afterUninstall = probeRegistryAndShortcuts(regKey, shortcutRoot)
    check('卸载注册表项已删除', afterUninstall.registryExists === false)
    check('桌面快捷方式已删除', !exists(shortcutRoot, 'Desktop', 'Weave.lnk'))
    check('开始菜单快捷方式已删除', !exists(shortcutRoot, 'StartMenu', 'Programs', 'Weave', 'Weave.lnk'))
    check('PATH 中的安装目录已移除', !pathListIncludes(readUserPath(), targetDir))
    check('PATH 其余条目已还原', samePathSet(readUserPath(), originalPath), `now=${pathParts(readUserPath()).length} parts`)
    check('卸载后用户数据 marker 仍在', fs.existsSync(markerPath))
    check('卸载输出提到用户的 Documents 目录', uninstall.output.includes(userDataDir), userDataDir)

    /* ----------------------------------------------------------------
     * 8. 汇总
     * -------------------------------------------------------------- */
    const passed = results.filter((item) => item.ok).length
    console.log('')
    console.log(`${passed}/${results.length} installer checks passed`)
    if (passed !== results.length) {
      console.log('')
      for (const item of results.filter((entry) => !entry.ok)) console.log(`  FAILED: ${item.name}${item.detail ? ' -- ' + item.detail : ''}`)
    }
    return passed === results.length ? 0 : 1
  } finally {
    // 无论成败都收拾干净：临时目录、测试注册表项、marker、用户 PATH。
    if (markerPath && fs.existsSync(markerPath) && !markerPreexisting) {
      try {
        fs.rmSync(markerPath, { force: true })
      } catch {
        /* 尽力而为 */
      }
    }
    for (const key of [regKey, corruptRegKey]) {
      const regPath = `HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${key}`
      // 不存在时 Remove-Item 会静默失败，这里不需要先判断。
      runPowerShellCode('cleanup-reg', `Remove-Item -LiteralPath ${psQuote(regPath)} -Recurse -Force -ErrorAction SilentlyContinue`)
    }
    // 如果卸载没跑成功，PATH 可能还带着测试目录，这里按原值还原。
    const currentPath = readUserPath()
    if (currentPath !== originalPath) {
      const restore = String.raw`
$value = ` + psQuote(originalPath) + String.raw`
if ([string]::IsNullOrEmpty($value)) {
  Remove-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue
} else {
  New-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -Value $value -PropertyType ExpandString -Force | Out-Null
}
`
      runPowerShellCode('cleanup-path', restore)
    }
    // 还原结果必须在删掉临时目录之前确认（探测脚本还要往那里写文件）。
    if (readUserPath() !== originalPath) {
      console.error(`警告：用户 PATH 未能完全还原，原值：${originalPath}`)
    }
    // 临时目录如果还残留（例如断言中途异常），一并删除。
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
    } catch {
      /* 临时目录删不掉不影响验收结论 */
    }
  }
}

main()
  .then((exitCode) => process.exit(exitCode))
  .catch((error) => {
    console.error(`M8 FAILED: ${error.message}`)
    process.exit(1)
  })
