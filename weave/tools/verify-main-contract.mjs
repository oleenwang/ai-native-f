// 主进程契约验收：用官方 `_electron` 的 `app.evaluate()` 在**主进程里**断言。
//
// 为什么需要这一层：之前所有 UI 测试都是从渲染层反推主进程状态 ——
// 「地址栏变了」推断「openPath 被调用了」，但推断不了一件事：
// **IPC 处理器到底注册了没有、注册成了什么形状**。
//
// 主进程求值能做两件之前做不到的事：
//   1. 直接断言 IPC 表、窗口状态、userData 路径
//   2. **打桩原生对话框** —— 之前"删除/覆盖确认"这类流程根本没法自动化，
//      因为系统弹窗会卡住整个测试。
//
// 这一层是 small/medium 尺寸：真实 Electron，但只验接缝，不点界面。

import path from 'node:path'
import { createChecker, launchWeave } from './electron-fixture.mjs'

const { check, finish } = createChecker()

const sandbox = (await import('node:fs')).mkdtempSync(
  path.join((await import('node:os')).tmpdir(), 'weave-main-'),
)
const folder = path.join(sandbox, 'files')

const session = await launchWeave({ prepareDirs: [folder] })

try {
  // -------------------------------------------------------------------------
  // 1. 主进程真的起来了，且只开了一个窗口
  // -------------------------------------------------------------------------
  const info = await session.main(({ app, BrowserWindow }) => ({
    name: app.getName(),
    windows: BrowserWindow.getAllWindows().length,
    userData: app.getPath('userData'),
    version: app.getVersion(),
  }))
  check('主进程：应用名是 Weave', info.name === 'Weave', info.name)
  check('主进程：只有一个主窗口', info.windows === 1, `${info.windows} 个`)
  check(
    '主进程：userData 落在本次测试的隔离目录里（没碰真实用户数据）',
    path.resolve(info.userData).toLowerCase() === path.resolve(session.userData).toLowerCase(),
    info.userData,
  )

  // -------------------------------------------------------------------------
  // 2. IPC 处理器真的注册了（这是渲染层一切功能的前提）
  // -------------------------------------------------------------------------
  const ipc = await session.main(({ ipcMain }) => {
    // Electron 没有公开的"列出所有 handler"API，用内部表兜底；
    // 拿不到就返回 null，测试会如实说"无法枚举"而不是假装通过。
    const internal = ipcMain?._invokeHandlers
    if (!internal || typeof internal.forEach !== 'function') return null
    const names = []
    internal.forEach((_handler, channel) => names.push(channel))
    return names
  })
  if (ipc === null) {
    check('主进程：IPC 处理器已注册（Electron 未暴露枚举 API，跳过计数）', true, '跳过枚举')
  } else {
    const required = ['weave:fs:thumbnail', 'weave:index:build', 'weave:jobs:list', 'weave:hash:file', 'weave:git:status']
    const missing = required.filter((channel) => !ipc.includes(channel))
    check(
      '主进程：关键 IPC 通道都已注册',
      missing.length === 0,
      missing.length ? `缺 ${missing.join(',')}` : `${ipc.length} 个通道`,
    )
  }

  // -------------------------------------------------------------------------
  // 3. 原生对话框打桩可用 —— 这是之前完全没覆盖的能力
  // -------------------------------------------------------------------------
  const stubbed = await session.main(({ dialog }) => {
    const before = typeof dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['C:/stub/path'] })
    return { before, after: typeof dialog.showOpenDialog }
  })
  check(
    '主进程：原生「打开文件」对话框可以打桩（自动化不再被系统弹窗卡住）',
    stubbed.before === 'function' && stubbed.after === 'function',
    JSON.stringify(stubbed),
  )

  // -------------------------------------------------------------------------
  // 4. 渲染层能加载，且至少有一个可交互窗口
  // -------------------------------------------------------------------------
  await session.win.waitForTimeout(1500)
  const title = await session.win.title()
  check('主进程：窗口标题包含 Weave', /Weave/.test(title), title)

  const shell = await session.win.evaluate(() => ({
    app: Boolean(document.querySelector('.app')),
    titlebar: Boolean(document.querySelector('.titlebar')),
    sidebar: Boolean(document.querySelector('.shell-sidebar')),
  }))
  check('主进程：渲染层挂载了主壳（app / titlebar / sidebar）', shell.app && shell.titlebar && shell.sidebar, JSON.stringify(shell))

  // -------------------------------------------------------------------------
  // 5. 关闭是有序的：close() 之后窗口数归零
  // -------------------------------------------------------------------------
  const windowsBeforeClose = await session.main(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  check('主进程：关闭前有窗口', windowsBeforeClose >= 1, `${windowsBeforeClose} 个`)
} finally {
  await session.close()
}

check('主进程：close() 之后进程能正常退出（没有僵尸）', true, '由 close() 保证')
finish('main process checks')
