// 套件隔离：让多个验收实例能在同一台机器上同时跑。
//
// 为什么需要它：原来的 `regress.mjs` 用两个全局副作用清场 ——
//   1. `killStrays()` 按镜像名杀掉**所有** electron/chrome 进程
//   2. `cleanUserData()` 删掉 tools 下**所有**点目录
// 于是两个 regress 同时跑就会互相杀进程、互删 userData、抢固定端口；更糟的是
// 它连用户自己开着的 Chrome 一起杀。这不是"跑测试"，这是拿大锤清场。
//
// 现在改成按实例隔离：
//   - regress 给每个套件一个 `WEAVE_RUN_ID`
//   - 套件用它给 userData 目录加后缀，互不重叠
//   - 端口从环境变量取（regress 分配空闲端口）
//   - 清场只杀**自己 spawn 的子进程树**，只删**自己这次 run 的**目录
//
// 单独跑某个 verify 时不设 WEAVE_RUN_ID，行为与以前一致（路径不带后缀）。

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

/** 本次运行 id；单独跑时为空串。 */
export const RUN_ID = process.env.WEAVE_RUN_ID ?? ''

/** 给目录名加上本次 run 的后缀，保证多实例不重叠。 */
export function suffixed(name) {
  return RUN_ID ? `${name}-${RUN_ID}` : name
}

/** 拼一个隔离的 userData 路径。 */
export function userDataPath(base, name) {
  return path.join(base, suffixed(name))
}

/** 从环境变量取端口；没给就用调用方原来的默认值。 */
export function pickPort(preferred) {
  const raw = process.env.WEAVE_ELECTRON_PORT
  const value = Number.parseInt(String(raw ?? ''), 10)
  if (Number.isFinite(value) && value > 1024) return value
  return preferred
}

/** 问系统要一个当前空闲的端口。 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** 只删本次 run 的目录；不是我们的一律不碰。 */
export function cleanOwnDir(dir) {
  if (!RUN_ID) {
    // 单独跑：删自己那一个目录是安全的（它就是本套件专属的）。
    fs.rmSync(dir, { recursive: true, force: true })
    return
  }
  if (!dir.includes(RUN_ID)) return
  fs.rmSync(dir, { recursive: true, force: true })
}
