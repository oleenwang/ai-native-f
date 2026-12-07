// Git 状态（纯 Node，调用系统 git 命令）。
//
// 目标：给文件管理器一个"这个文件夹在哪个分支、每个文件被打过什么标记"的答案。
// 设计约束：
//
//   1. **不假装干净。** 不是 Git 仓库 / 找不到 git 时，必须如实把这件事返回
//      （`isRepo: false` / `gitAvailable: false` + 一句人话），而不是给一个空列表 ——
//      "0 个改动"和"这里根本没有版本控制"对用户是两件完全不同的事。
//   2. **只读。** 只跑 `rev-parse` / `symbolic-ref` / `status`。`GIT_OPTIONAL_LOCKS=0`
//      让 status 不去刷写索引；这个模块绝不写仓库。
//   3. **纯 Node，可脱离桌面壳单测。** 不 require electron；路径校验由调用方
//      （main.cjs 的 fs-service allowlist）负责，这里只判断路径本身存在。
//   4. **git 位置要能找得到。** Windows 上 git 常常不在 PATH 里（本机就是），
//      所以按 env → PATH → 仓库自带便携 git → 常见安装位置 的顺序探测，探测结果
//      缓存；找不到就返回 `gitAvailable: false`，不影响其它功能。
//
// 状态映射（porcelain v1 的 XY 两位）：
//   U 冲突（DD/AU/UD/UA/DU/AA/UU）   ? 未跟踪   A 新增   D 删除
//   R 重命名   C 复制   M 修改   T 类型变更
// 优先级按"用户更该先看到哪个"排：冲突 > 未跟踪 > 新增 > 删除 > 重命名 > 修改 > 类型变更。
//
//   node -e "require('./electron/git-status.cjs').statusFor('.').then(console.log)"

const { execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

/** 单次 git 调用的超时。status 在超大仓库上可能慢，但不能把 UI 挂死。 */
const GIT_TIMEOUT_MS = 8000
/** stdout 上限：porcelain 每行几十字节，8MB 足够几万个文件且防止内存失控。 */
const GIT_MAX_BUFFER = 8 * 1024 * 1024
/** 返回给渲染层的条目上限。界面只需要当前目录能看到的那部分。 */
const MAX_ENTRIES = 5000

/** 冲突码：这些 XY 组合表示 index/worktree 两侧都改过，git 自己也无法自动合并。 */
const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

const CODE_LABELS = {
  M: '修改',
  A: '新增',
  D: '删除',
  '?': '未跟踪',
  U: '冲突',
  R: '重命名',
  C: '复制',
  T: '类型变更',
}

/** 本仓库自带的便携 git（离线环境 / CI 用）：<repo>/.tools/mingit/cmd/git.exe */
const REPO_LOCAL_GIT = path.resolve(__dirname, '..', '..', '.tools', 'mingit', 'cmd', 'git.exe')

/** 常见安装位置（Windows）。git 不在 PATH 时按这里找。 */
function commonGitPaths() {
  const candidates = []
  if (process.platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local')
    candidates.push(
      path.join(programFiles, 'Git', 'cmd', 'git.exe'),
      path.join(programFilesX86, 'Git', 'cmd', 'git.exe'),
      path.join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe'),
      path.join(localAppData, 'Git', 'cmd', 'git.exe'),
    )
  }
  candidates.push(REPO_LOCAL_GIT)
  return candidates
}

/** 一次 git 调用的结果。失败也返回值，不抛。 */
function runGit(gitExe, args, cwd) {
  return new Promise((resolve) => {
    execFile(
      gitExe,
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: {
          ...process.env,
          // 只读、不交互：CI / 自动化里任何一个提问都会变成超时。
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          // 稳定的英文错误信息：我们靠 "not a git repository" 判断，而不是靠退出码。
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            code: typeof error.code === 'number' ? error.code : null,
            stdout: stdout ?? '',
            stderr: stderr ?? String(error.message ?? ''),
            spawnError: error.code === 'ENOENT' ? 'ENOENT' : null,
          })
          return
        }
        resolve({ ok: true, code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )
  })
}

/** 探测一个候选 git 是否真的能跑。 */
async function probeGit(candidate) {
  const result = await runGit(candidate, ['--version'], undefined)
  if (!result.ok) return null
  const match = /git version\s+(\S+)/i.exec(result.stdout ?? '')
  return { exe: candidate, version: match ? match[1] : null }
}

let resolvedGit = null
let resolvingGit = null

/**
 * 找到可用的 git。
 *
 * 缓存：探测要跑子进程，不该每次状态查询都做一遍。`WEAVE_GIT_EXE` 仍然每次看 ——
 * 验收脚本会在启动前设置它。
 */
async function resolveGit() {
  const fromEnv = String(process.env.WEAVE_GIT_EXE ?? '').trim()
  if (fromEnv) {
    const probed = await probeGit(fromEnv)
    if (probed) return probed
    // 指定了却跑不起来：如实说，不要悄悄退回到别的 git —— 那样测试会"通过"，
    // 而用户拿到的其实是另一个版本的行为。
    return { exe: fromEnv, version: null, error: `WEAVE_GIT_EXE 指定的 git 跑不起来：${fromEnv}` }
  }
  if (resolvedGit) return resolvedGit
  if (resolvingGit) return resolvingGit

  resolvingGit = (async () => {
    const candidates = ['git', ...commonGitPaths()]
    for (const candidate of candidates) {
      const probed = await probeGit(candidate)
      if (probed) {
        resolvedGit = probed
        return probed
      }
    }
    return { exe: null, version: null, error: '找不到 git 命令（PATH 与常见安装位置都没有）' }
  })()
  const result = await resolvingGit
  resolvingGit = null
  return result
}

/** 把 porcelain 的两位状态码映射成一个字符。 */
function codeFor(xy) {
  if (CONFLICT_CODES.has(xy)) return 'U'
  if (xy === '??') return '?'
  if (xy.includes('A')) return 'A'
  if (xy.includes('D')) return 'D'
  if (xy.includes('R')) return 'R'
  if (xy.includes('C')) return 'C'
  if (xy.includes('M')) return 'M'
  if (xy.includes('T')) return 'T'
  if (xy === '!!') return null
  // 剩下的（比如 ` M`、`M ` 已经覆盖；`??` 已覆盖）按"有改动"处理，不返回空。
  return xy.trim() ? 'M' : null
}

/**
 * 解析 `git status --porcelain=v1 -z` 的记录数组（调用方已经按 NUL 切开）。
 *
 * -z 用 NUL 分隔，路径**不做引号转义**（`core.quotepath` 也不影响 -z），所以中文
 * 文件名能原样还原。重命名/复制条目后面**紧跟一条**原路径记录，必须吃掉，否则
 * 下一条会被当成一个新文件。
 */
function parsePorcelainZ(records) {
  const entries = []
  let truncated = false
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record || record.length < 4) continue
    const xy = record.slice(0, 2)
    const relative = record.slice(3)
    const renamed = xy[0] === 'R' || xy[0] === 'C'
    const original = renamed ? records[index + 1] ?? null : null
    if (renamed) index += 1

    const code = codeFor(xy)
    if (!code) continue
    if (entries.length >= MAX_ENTRIES) {
      truncated = true
      continue
    }
    entries.push({ relative, code, xy, original, label: CODE_LABELS[code] ?? code })
  }
  return { entries, truncated }
}

/** 分支名。detached HEAD / 空仓库都要说清楚，而不是返回一个看不出问题的空串。 */
async function readBranch(gitExe, cwd) {
  const symbolic = await runGit(gitExe, ['symbolic-ref', '--short', '-q', 'HEAD'], cwd)
  if (symbolic.ok && symbolic.stdout.trim()) {
    return { branch: symbolic.stdout.trim(), detached: false }
  }
  // 没提交的空仓库：HEAD 指向 unborn 分支，symbolic-ref 其实会成功；保险起见再查一次。
  const short = await runGit(gitExe, ['rev-parse', '--short', 'HEAD'], cwd)
  if (short.ok && short.stdout.trim()) return { branch: short.stdout.trim(), detached: true }
  return { branch: null, detached: false }
}

/**
 * 查一个文件夹的 git 状态。
 *
 * 返回的 `entries` 条目的 `path` 是**绝对路径**（和文件列表里的 FileEntry.path 一样），
 * `relativeToFolder` 是相对传入文件夹的路径（用于显示）。
 *
 * @param {string} folder
 * @returns {Promise<{
 *   ok: boolean,
 *   folder: string,
 *   isRepo: boolean,
 *   gitAvailable: boolean,
 *   gitVersion?: string | null,
 *   gitExe?: string | null,
 *   repoRoot?: string,
 *   branch?: string | null,
 *   detached?: boolean,
 *   entries?: { path: string, relative: string, relativeToFolder: string, code: string, xy: string, label: string, original?: string | null }[],
 *   counts?: { total: number, modified: number, added: number, deleted: number, untracked: number, conflicted: number },
 *   clean?: boolean,
 *   truncated?: boolean,
 *   message?: string,
 *   error?: string,
 *   durationMs?: number,
 * }>}
 */
async function statusFor(folder) {
  const startedAt = Date.now()
  const target = path.resolve(String(folder ?? ''))
  const base = {
    ok: false,
    folder: target,
    isRepo: false,
    gitAvailable: false,
    branch: null,
    detached: false,
    entries: [],
  }

  // 路径本身不存在 / 不是目录：这是"文件夹都不对"，不是 git 的问题，直接说。
  try {
    if (!fs.statSync(target).isDirectory()) {
      return { ...base, error: '不是一个文件夹', message: '不是一个文件夹', durationMs: Date.now() - startedAt }
    }
  } catch {
    return { ...base, error: '文件夹不存在或读不到', message: '文件夹不存在或读不到', durationMs: Date.now() - startedAt }
  }

  const git = await resolveGit()
  if (!git.exe || !git.version) {
    return {
      ...base,
      gitAvailable: false,
      error: git.error ?? '找不到 git 命令',
      message: '找不到 git 命令，看不到分支与改动状态（其它功能不受影响）',
      durationMs: Date.now() - startedAt,
    }
  }

  // 是不是仓库、仓库根在哪：一次问清楚。
  const inside = await runGit(
    git.exe,
    ['rev-parse', '--is-inside-work-tree', '--show-toplevel'],
    target,
  )
  if (!inside.ok) {
    const stderr = String(inside.stderr ?? '')
    const notRepo = /not a git repository/i.test(stderr) || inside.code === 128
    return {
      ...base,
      gitAvailable: true,
      gitExe: git.exe,
      gitVersion: git.version,
      isRepo: false,
      message: notRepo ? '不是 Git 仓库' : `读不到 Git 状态：${stderr.trim() || 'git 返回失败'}`,
      ...(notRepo ? {} : { error: stderr.trim() || 'git rev-parse 失败' }),
      durationMs: Date.now() - startedAt,
    }
  }

  const lines = inside.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  // 两条输出谁在前不确定：一条是 "true"，另一条是仓库根路径。
  const workTree = lines.includes('true')
  const repoRoot = lines.find((line) => line !== 'true') ?? ''
  if (!workTree || !repoRoot) {
    return {
      ...base,
      gitAvailable: true,
      gitExe: git.exe,
      gitVersion: git.version,
      isRepo: false,
      message: '不是 Git 工作树（可能是裸仓库或子目录不属于工作树）',
      durationMs: Date.now() - startedAt,
    }
  }

  const { branch, detached } = await readBranch(git.exe, repoRoot)

  // 整个仓库一次查完：`git -C <repoRoot>` 的 porcelain 路径相对仓库根，稳定；
  // 从子目录跑会让输出相对 cwd，还得再还原一次，容易出错。
  //
  // 刻意**不用** `--untracked-files=all`：那会把未跟踪目录里每个文件都列出来，
  // 在有构建产物的目录里可以拖到几秒。默认模式下未跟踪文件仍然单独列出（界面上
  // 就是 `? file`），未跟踪**目录**折成一条 `? dir/` —— 对一个"每行一个色标"的
  // 文件列表来说，这正是要显示的东西。
  const status = await runGit(
    git.exe,
    ['status', '--porcelain=v1', '-z'],
    repoRoot,
  )
  if (!status.ok) {
    return {
      ...base,
      ok: false,
      gitAvailable: true,
      gitExe: git.exe,
      gitVersion: git.version,
      isRepo: true,
      repoRoot,
      branch,
      detached,
      error: `git status 失败：${String(status.stderr ?? '').trim() || '未知错误'}`,
      message: `git status 失败：${String(status.stderr ?? '').trim() || '未知错误'}`,
      durationMs: Date.now() - startedAt,
    }
  }

  const { entries: raw, truncated } = parsePorcelainZ(String(status.stdout ?? '').split('\0'))
  const normalizedFolder = process.platform === 'win32' ? target.toLowerCase() : target
  const entries = raw.map((entry) => {
    const absolute = path.join(repoRoot, ...entry.relative.split('/'))
    const fromRoot = path.relative(repoRoot, target) || ''
    const relativeToFolder = fromRoot
      ? path.relative(target, absolute)
      : entry.relative.split('/').join(path.sep)
    return {
      path: absolute,
      relative: entry.relative,
      relativeToFolder,
      code: entry.code,
      xy: entry.xy,
      label: entry.label,
      ...(entry.original ? { original: entry.original } : {}),
    }
  })
  // 只把"落在当前文件夹子树里"的改动算进计数：顶栏要显示的是这个目录的脏不脏。
  const inFolder = entries.filter((entry) => {
    const value = process.platform === 'win32' ? entry.path.toLowerCase() : entry.path
    return value === normalizedFolder || value.startsWith(normalizedFolder + path.sep)
  })

  const counts = { total: inFolder.length, modified: 0, added: 0, deleted: 0, untracked: 0, conflicted: 0 }
  for (const entry of inFolder) {
    if (entry.code === 'M') counts.modified += 1
    else if (entry.code === 'A') counts.added += 1
    else if (entry.code === 'D') counts.deleted += 1
    else if (entry.code === '?') counts.untracked += 1
    else if (entry.code === 'U') counts.conflicted += 1
    // R / C / T 不单列计数：它们已经计入 total，界面上靠色标说明。
  }

  return {
    ok: true,
    folder: target,
    isRepo: true,
    gitAvailable: true,
    gitExe: git.exe,
    gitVersion: git.version,
    repoRoot,
    branch,
    detached,
    entries,
    counts,
    // 整个仓库的改动数也带上：文件列表只显示当前目录，但"仓库里还有别处是脏的"
    // 这件事对用户是有用的，且不需要第二次调用。
    repoCounts: (() => {
      const all = { total: entries.length, modified: 0, added: 0, deleted: 0, untracked: 0, conflicted: 0 }
      for (const entry of entries) {
        if (entry.code === 'M') all.modified += 1
        else if (entry.code === 'A') all.added += 1
        else if (entry.code === 'D') all.deleted += 1
        else if (entry.code === '?') all.untracked += 1
        else if (entry.code === 'U') all.conflicted += 1
      }
      return all
    })(),
    clean: inFolder.length === 0,
    truncated,
    message: inFolder.length === 0 ? '工作区干净（这个文件夹没有改动）' : `${inFolder.length} 个改动`,
    durationMs: Date.now() - startedAt,
  }
}

module.exports = {
  statusFor,
  resolveGit,
  parsePorcelainZ,
  codeFor,
  CODE_LABELS,
  MAX_ENTRIES,
  REPO_LOCAL_GIT,
}
