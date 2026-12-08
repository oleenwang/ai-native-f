// Electron 测试夹具：用 **Playwright 官方 `_electron` API**，而不是手搓 CDP。
//
// 为什么换：之前每个套件都自己 spawn `electron.exe --remote-debugging-port`，
// 然后轮询 /json/version、自己 connectOverCDP。这是把官方已经封好的东西
// 重写了一遍，代价有三：
//   1. 大量代码重复（每个套件 60–100 行启动/清理样板）
//   2. 启动与关闭靠轮询 + 固定 sleep，是 flaky 的主要来源
//   3. **拿不到主进程** —— 只能从 DOM 猜状态，也测不了原生对话框
//
// 官方 API 直接给：
//   app.evaluate(({ app, BrowserWindow, dialog }) => ...)  → 主进程里跑代码
//   app.firstWindow()                                      → 不用轮询 devtools
//   dialog.showOpenDialog = ...                            → 原生对话框打桩
//   app.close()                                            → 有序关闭
//
// 用法：
//   const app = await launchWeave({ userData, env })
//   const win = await app.firstWindow()
//   await app.evaluate(...)   // 主进程断言
//   await app.close()

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
export const WEAVE_ROOT = path.resolve(here, '..')
export const ELECTRON_EXE = path.join(WEAVE_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')

/** 造一个隔离的临时 userData（不碰真实用户数据）。 */
export function makeUserData(prefix = 'weave-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** 递归删除，容忍 Windows 上的短暂占用。 */
export async function removeDirWithRetry(target, attempts = 20) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
      return true
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  return false
}

/**
 * 启动 Weave。
 *
 * @param {object} options
 * @param {string} [options.userData] 隔离的 userData 目录（不给就建临时目录）
 * @param {string[]} [options.args] 额外参数
 * @param {Record<string,string>} [options.env] 额外环境变量
 * @param {string[]} [options.prepareDirs] 启动前要创建的目录
 */
export async function launchWeave(options = {}) {
  const userData = options.userData ?? makeUserData()
  fs.mkdirSync(userData, { recursive: true })
  for (const dir of options.prepareDirs ?? []) fs.mkdirSync(dir, { recursive: true })

  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData, ...(options.env ?? {}) }
  // 继承来的 ELECTRON_RUN_AS_NODE 会让 Electron 退化成纯 Node，窗口起不来。
  delete env.ELECTRON_RUN_AS_NODE

  const app = await electron.launch({
    executablePath: ELECTRON_EXE,
    args: [path.join(WEAVE_ROOT, 'electron', 'main.cjs'), ...(options.args ?? [])],
    env,
    timeout: options.timeout ?? 45000,
  })

  const win = await app.firstWindow()
  await win.waitForLoadState('domcontentloaded').catch(() => {})

  return {
    app,
    win,
    userData,
    /** 主进程求值：断言窗口数、IPC 注册、打桩对话框。 */
    main: (fn, arg) => app.evaluate(fn, arg),
    /** 打桩原生对话框，返回固定结果（否则自动化会被系统弹窗卡住）。 */
    async stubDialog(kind, result) {
      return app.evaluate(
        ({ dialog }, payload) => {
          const target = dialog[payload.kind]
          if (typeof target !== 'function') return false
          target.call(dialog, async () => payload.result)
          return true
        },
        { kind, result },
      )
    },
    /**
     * 关闭应用。
     *
     * `cleanup` 默认 true（删掉本次的临时 userData）。
     * **做重启测试时必须传 false** —— 否则你在测"重启"的时候，其实每次都
     * 起在一个全新的空目录上，等于什么也没测。（这个坑我在
     * verify-tabs-persist 里真踩了一次，是测试自己把它抓出来的。）
     */
    async close({ cleanup = true } = {}) {
      try {
        await app.close()
      } catch {
        /* 已经退出 */
      }
      if (cleanup) await removeDirWithRetry(userData)
    },
  }
}

/**
 * 极简断言器：保持各套件输出格式一致（regress 靠 `N/M ... checks passed` 解析）。
 */
export function createChecker() {
  const results = []
  return {
    check(name, ok, detail = '') {
      results.push({ name, ok: Boolean(ok), detail })
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
    },
    skip(name, why) {
      results.push({ name, ok: true, skipped: true, detail: why })
      console.log(`SKIP  ${name}  -- ${why}`)
    },
    finish(label = 'checks') {
      const failed = results.filter((item) => !item.ok)
      if (failed.length) {
        console.error('\nfailed checks:')
        for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
      }
      console.log(`\n${results.length - failed.length}/${results.length} ${label} passed`)
      process.exit(failed.length ? 1 : 0)
    },
  }
}
