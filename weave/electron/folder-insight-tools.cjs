// 把 folder-insight 接到 MCP 工具面。
//
// 三个新工具，都是 read-only（只给 AI 看不给 AI 动）：
//   weave_folder_profile    文件夹画像
//   weave_folder_duplicates 重复文件
//   weave_folder_suggest    整理建议（只给方案）
//
// 为什么是 read-only：Pulse 的助手原则是"先给方案、由你确认"。如果 AI 能直接
// 删文件，"建议"就失去了意义 —— AI 应该在我们的动作表里走确认流程，而不是
// 通过一个新工具绕过它。

const fs = require('node:fs')
const path = require('node:path')
const fsService = require('./fs-service.cjs')
const insight = require('./folder-insight.cjs')

/** 工具面共用的参数校验：绝对路径 + allowlist。 */
function resolveFolderArg(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return { ok: false, error: '需要文件夹的绝对路径（path）' }
  if (!path.isAbsolute(value)) return { ok: false, error: `文件夹必须是绝对路径：${value}` }
  const safe = fsService.resolveSafe(value)
  if (!safe.ok) return { ok: false, error: safe.reason ?? '路径不在允许浏览的根目录内' }
  if (!fs.existsSync(safe.path)) return { ok: false, error: `目录不存在：${safe.path}` }
  if (!fs.statSync(safe.path).isDirectory()) return { ok: false, error: `不是目录：${safe.path}` }
  return { ok: true, path: safe.path }
}

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function failure(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/** 遍历参数的上限：AI 可能传一个巨大的目录，得有刹车。 */
function readOptions(input) {
  const num = (value, fallback) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback
  }
  return {
    maxDepth: num(input.maxDepth, 4),
    maxEntries: num(input.maxEntries, 20000),
    includeHidden: input.includeHidden === true,
    limit: num(input.limit, 50),
  }
}

/**
 * 派发 insight 工具。
 *
 * @param {string} name weave_folder_profile | weave_folder_duplicates | weave_folder_suggest
 * @param {object} input
 */
async function run(name, input) {
  const target = resolveFolderArg(input.path)
  if (!target.ok) return failure(target.error)

  const options = readOptions(input)

  try {
    if (name === 'weave_folder_profile') {
      return text(insight.profile(target.path, options))
    }
    if (name === 'weave_folder_duplicates') {
      return text(insight.duplicates(target.path, options))
    }
    if (name === 'weave_folder_suggest') {
      return text(insight.suggest(target.path, options))
    }
    return failure(`未知的文件夹洞察工具：${name}`)
  } catch (error) {
    // 分析失败必须说清楚原因，不能让 AI 收到一个空结果以为"没问题"
    return failure(`分析文件夹失败：${String(error?.message ?? error)}`)
  }
}

module.exports = { run, resolveFolderArg }
