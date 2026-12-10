// 目录监听：让列表跟着磁盘走，而不是等用户按 F5。
//
// 为什么必须做：Windows 资源管理器最经典的毛病之一就是"新建/删除文件后列表不
// 刷新，要手按 F5"。我们原来连监听都没有 —— 于是同一个根因造成两种表现：
//   1. 外部新增文件看不到（用户以为没生效，重复操作）
//   2. 目录被外部删掉后，界面还停在上一次成功读到的内容里（把"不存在"显示成"空"）
//
// 设计取舍：
//   - 用 fs.watch（递归在 Windows 上代价高且不可靠，这里只监听当前这一层）
//   - 事件很密（一次保存可能触发多个），所以**去抖 150ms** 再通知渲染层
//   - 目录被删/改名时 fs.watch 会自己失效；这里把它当成"变了"，让渲染层重读一次，
//     从而如实显示"读不到"，而不是继续展示旧内容
//   - 只允许监听 allowlist 内的路径（和所有文件通道同一套规则）

const fs = require('node:fs')
const fsService = require('./fs-service.cjs')

const DEBOUNCE_MS = 150

/* 应用自己写完文件后的静默窗口。
 *
 * 没有这个窗口会发生什么：用户在 Weave 里新建一个文件夹 → 界面自己刷新一次，
 * 紧接着文件监听又触发一次刷新。两次刷新在视觉上是闪一下，在测试里就是
 * 竞态（断言恰好落在两次刷新之间）。真正的"外部改动"不需要这个窗口。 */
const SELF_QUIET_MS = 400
let lastSelfWriteAt = 0

/** 由写操作通道在成功后调用，标记这是"我们自己改的"。 */
function markSelfWrite() {
  lastSelfWriteAt = Date.now()
}

/** senderId -> { folder, watcher, timer } */
const active = new Map()

function stop(senderId) {
  const entry = active.get(senderId)
  if (!entry) return
  if (entry.timer) clearTimeout(entry.timer)
  try {
    entry.watcher.close()
  } catch {
    /* 已经关闭 */
  }
  active.delete(senderId)
}

/**
 * 开始监听一个目录（同一个 sender 只保留一个）。
 *
 * @param {string|number} senderId 用来区分不同窗口
 * @param {string} folder
 * @param {(folder: string, reason: string) => void} notify
 * @returns {{ ok: boolean, error?: string, folder?: string }}
 */
function watch(senderId, folder, notify) {
  stop(senderId)

  const safe = fsService.resolveSafe(folder)
  if (!safe.ok) return { ok: false, error: safe.reason }

  let watcher
  try {
    // 监听目录本身：新建/删除/改名都在这一层可见
    watcher = fs.watch(safe.path, { persistent: false }, () => {
      const entry = active.get(senderId)
      if (!entry) return
      /* **前沿去抖**：已经有定时器在等就不再重置。
       *
       * 这一点是实测逼出来的：目录被删掉之后，Windows 的 fs.watch 会持续刷出
       * 大量 rename 事件（实测上百个）。如果用常规的"每次事件重置定时器"，
       * 定时器永远等不到静默，通知就永远发不出去 —— 界面于是停在旧内容上，
       * 把"不存在"显示成"空目录"。
       * 前沿去抖保证最多 DEBOUNCE_MS 之后一定有一次通知。 */
      if (entry.timer) return
      if (Date.now() - lastSelfWriteAt < SELF_QUIET_MS) return
      entry.timer = setTimeout(() => {
        entry.timer = null
        // 存活检查：目录可能已经被删掉了。这种情况也要通知，否则界面会一直
        // 展示上一次成功读到的内容。
        const alive = (() => {
          try {
            return fs.statSync(safe.path).isDirectory()
          } catch {
            return false
          }
        })()
        notify(safe.path, alive ? 'changed' : 'gone')
        if (!alive) stop(senderId)
      }, DEBOUNCE_MS)
    })
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }

  // 监听期间的错误（权限、目录被删）不能让进程崩
  watcher.on('error', () => {
    stop(senderId)
    notify(safe.path, 'gone')
  })

  active.set(senderId, { folder: safe.path, watcher, timer: null })
  return { ok: true, folder: safe.path }
}

/** 窗口关闭时清理，避免监听泄漏。 */
function stopAll() {
  for (const senderId of [...active.keys()]) stop(senderId)
}

module.exports = { watch, stop, stopAll, markSelfWrite, DEBOUNCE_MS, SELF_QUIET_MS }
