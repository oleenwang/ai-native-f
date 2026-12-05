// 测试脚手架共用的小工具。
//
// 存在理由：验收脚本每次都要清空自己的 Electron userData，但上一轮跑完的
// Electron 进程可能还没完全退出，目录仍被占用，rmSync 抛 EPERM。
// 这会让"代码没问题"的一轮被判成失败——环境噪声不该污染验收结论。

import fs from 'node:fs'

const sleepSync = (ms) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    /* 刻意同步等待：调用点都是同步流程，改成异步会波及整条启动链 */
  }
}

/**
 * 删除一个目录，遇到占用时重试。
 *
 * @param {string} dir
 * @param {{ attempts?: number, delayMs?: number }} [options]
 * @returns {boolean} 是否最终删掉（或本来就不存在）
 */
export function removeDirWithRetry(dir, options = {}) {
  const attempts = options.attempts ?? 30
  const delayMs = options.delayMs ?? 400

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!fs.existsSync(dir)) return true
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      if (!fs.existsSync(dir)) return true
    } catch {
      /* 被占用，等一会儿再试 */
    }
    sleepSync(delayMs)
  }

  console.error(
    `[test-utils] 无法清理 ${dir}：仍有进程占用。` +
      '请确认没有残留的 electron/chrome 进程，然后重试。',
  )
  return false
}
