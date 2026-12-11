import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { store, useStoreSnapshot } from './state/store'
import { createActions, ActionRegistry, type ActionResult, type ActionPreview } from './core/actions'
import { divergenceOf } from './core/contract'
import { checkPermission, defaultPermissions, groupSpec as groupSpecOf, type PermissionState } from './core/permissions'
import type { Grant } from './core/grants'
import { resolveLocation, joinPath, basename } from './core/location'
import { matchShortcut } from './core/shortcuts'
import TitleBar from './components/TitleBar'
import NavTree from './components/NavTree'
import PaneGrid from './components/PaneGrid'
import AssistantPanel from './components/AssistantPanel'
import StatusBar from './components/StatusBar'
import { lazy, Suspense } from 'react'

/* 首屏用不到的面板改成懒加载。
 *
 * 设置、重命名、活动、对比这四个只在用户主动打开时才出现，却一直被编进启动
 * 包里 —— 合计约 86KB 源码，压缩后是启动时要解析和执行的代码。
 * 拆出去之后启动包更小、首屏更快，代价只是第一次打开时多一次本地模块加载
 * （Electron 里是从磁盘读已打包的 chunk，几毫秒）。 */
const SettingsDialog = lazy(() => import('./components/SettingsDialog'))
const RenameDialog = lazy(() => import('./components/RenameDialog'))
const ActivityPanel = lazy(() => import('./components/ActivityPanel'))
const ComparePanel = lazy(() => import('./components/ComparePanel'))
import CommandPalette from './components/CommandPalette'
import QuickSearch from './components/QuickSearch'
import AliasDialog from './components/AliasDialog'
import JobPanel from './components/JobPanel'
import { openCompare } from './components/ComparePanel'
import ContextMenu from './components/ContextMenu'
import ConfirmDialog from './components/ConfirmDialog'
import { MockAssistantProvider } from './mock/assistant'
import { listDirectory, MOCK_ROOT } from './mock/fs'
import {
  defaultRoot,
  isElectron,
  createFolder,
  moveEntries,
  renameEntry,
  trashEntries,
  recordUndoEntry,
  statEntry,
} from './core/fs-bridge'
import { webviewReload } from './core/webview-bridge'

const assistant = new MockAssistantProvider()
void assistant.connect()

/**
 * Single entry point for every state change.
 *
 * Menus, keyboard shortcuts, the command palette and the assistant all call
 * this, which is what keeps the UI and the agent from diverging.
 */
async function applyAction(id: string, args: Record<string, unknown>): Promise<ActionResult> {
  const ctx = store.context()
  const registry = useRegistryRef.current
  const def = registry?.get(id)

  if (!def) {
    store.showToast(`未知动作：${id}`, 'warn')
    return { ok: false, message: `unknown action ${id}` }
  }

  // Permission gate. The prototype shows the prompt inline as a toast; the
  // product renders a real confirmation card.
  //
  // `path` matters: a folder-scoped grant is only honoured when the gate knows
  // which directory the action touches. Without it every action would fall back
  // to asking, and the grant would look broken.
  const actionPath = actionTargetPath(id, args, store.getSnapshot())

  // 预演：在向用户要授权之前算好，确认卡展示的就是这份快照，执行后拿同一份比对偏差。
  // 硬约束：preview 只读目录/索引，不做任何写操作（见 docs/ops-preview.md）。
  let preview: ActionPreview | undefined
  if (def.preview) {
    try {
      preview = await def.preview(args, ctx)
    } catch (error) {
      // 预演自己挂了也要如实说：不能装作"没问题"，更不能因此放行。
      preview = {
        changes: [],
        warnings: [],
        unavailable: `预演失败：${(error as Error)?.message ?? String(error)}`,
      }
    }
  }

  const outcome = checkPermission(def.risk, usePermissionsRef.current, {
    domain: typeof args.url === 'string' ? safeHost(args.url) : undefined,
    approvedDomains: useApprovedDomainsRef.current,
    path: actionPath,
    grants: useGrantsRef.current,
  })

  if (outcome.kind === 'refuse') {
    store.showToast(outcome.reason, 'warn')
    return { ok: false, message: outcome.reason }
  }

  if (outcome.kind === 'ask') {
    const groupSpec = groupSpecOf(outcome.group)
    const decision = await store.requestConfirm({
      actionId: id,
      title: def.title,
      reason: outcome.reason,
      group: outcome.group,
      args,
      path: actionPath,
      allowAlwaysAllow: groupSpec.allowAlwaysAllow,
      ...(preview ? { preview } : {}),
    })
    if (!decision.allow) {
      store.showToast('已取消', 'info')
      return { ok: false, message: 'user denied' }
    }
  }

  // 执行前重新校验一次：信任的是磁盘上的结果，不是预演时的快照。
  // 放在授权之后是刻意的：授权问的是"这个分组能不能做"，校验问的是"这组参数能不能做"，
  // 先让用户决定是否授权，再告诉他参数有问题，与原有交互顺序一致。
  if (def.validate) {
    const validation = def.validate(args, store.context())
    if (!validation.enabled) {
      const why = validation.why ?? '这次操作不能执行'
      store.showToast(why, 'warn')
      return { ok: false, message: why }
    }
    if (validation.normalized) args = validation.normalized
  }

  const result = await (async (): Promise<ActionResult> => {
    switch (id) {
    case 'nav.go': {
      const location = resolveLocation(String(args.location ?? ''))
      if (location.kind === 'web') store.openWeb(location.url)
      else store.openPath(location.path)
      return { ok: true }
    }
    case 'nav.back':
      store.navigateHistory(-1)
      return { ok: true }
    case 'nav.forward':
      store.navigateHistory(1)
      return { ok: true }
    case 'tab.new':
      store.newTab()
      return { ok: true }
    case 'tab.close':
      store.closeTab(String(args.tabId ?? store.getSnapshot().activeTabId))
      return { ok: true }
    case 'tab.next': {
      const { tabs, activeTabId } = store.getSnapshot()
      const index = tabs.findIndex((t) => t.id === activeTabId)
      store.selectTab(tabs[(index + 1) % tabs.length].id)
      return { ok: true }
    }
    case 'pane.split':
      store.splitPane()
      return { ok: true }
    case 'pane.close':
      store.closePane(String(args.paneId ?? store.activePane().id))
      return { ok: true }
    case 'pane.focus':
      store.setActivePane(String(args.paneId ?? ctx.activePaneId))
      return { ok: true }
    case 'pane.compare': {
      // Compare the two file panes' current directories. args.left/right are
      // accepted so the assistant or an MCP client can name the pair directly.
      const filePanes = ctx.panes.filter((pane) => pane.kind === 'files')
      const left =
        typeof args.left === 'string' && args.left
          ? args.left
          : (filePanes[0]?.files?.path ?? '')
      const right =
        typeof args.right === 'string' && args.right
          ? args.right
          : (filePanes[1]?.files?.path ?? '')
      if (!left || !right) {
        store.showToast('对比需要两个文件窗格，先分栏', 'warn')
        return { ok: false, message: '需要两个文件窗格' }
      }
      openCompare({ left, right })
      return { ok: true, message: `对比 ${left} ↔ ${right}`, data: { left, right } }
    }
    case 'file.open': {
      const path = String(args.path ?? '')
      // 直接问磁盘拿这一个条目的信息。
      // 不能用当前目录的列表去找 —— 那只能找到"正打开着的目录"里的东西，
      // AI 说的路径往往在别处；找不到时的正确反应是如实报告，不是假装成功。
      const entry = await statEntry(path)
      if (entry?.type === 'directory') {
        store.openPath(path)
        return { ok: true }
      }
      // A .url entry opens as a website, in this pane.
      if (entry?.url) {
        store.openWeb(entry.url)
        return { ok: true }
      }

      /* 普通文件：切到它所在目录并选中它。
       *
       * 之前这里只弹一句 toast 就返回 ok:true —— 那是**假装成功**：AI 以为
       * 文件被打开了，用户屏幕上什么都没变，两者对同一件事的理解不一致。
       * "打开一个文件"对文件管理器来说就是"让我看见它、并能接着操作它"，
       * 所以这里做的是导航 + 选中，并在返回消息里说清楚做了什么。 */
      const folder = dirOf(path)
      if (!folder || !entry) {
        return { ok: false, message: `找不到 ${basename(path)}：它可能已被移动或删除` }
      }
      store.openPath(folder)
      store.clearSelection()
      store.toggleSelection(path)
      return { ok: true, message: `已打开 ${basename(path)} 所在目录并选中它` }
    }
    case 'file.openWeb': {
      const path = String(args.path ?? '')
      const entry = listDirectory(dirOf(path)).find((e) => e.path === path)
      store.openWeb(entry?.url ?? String(args.url ?? 'https://example.com/'))
      return { ok: true }
    }
    case 'web.open':
      store.openWeb(String(args.url ?? 'https://example.com/'))
      return { ok: true }
    case 'web.fill': {
      const pane = store.activePane()
      if (pane.kind !== 'web') {
        store.showToast('当前窗格不是网页', 'warn')
        return { ok: false, message: 'not a web pane' }
      }
      const fields = Array.isArray(args.fields) ? args.fields : []
      const result = await window.weave?.browser?.fill?.(pane.id, fields)
      if (!result?.ok) {
        store.showToast(result?.error ?? '填写失败', 'warn')
        return { ok: false, message: result?.error }
      }
      store.showToast(`已填写 ${result.filled ?? 0} 个字段`)
      return { ok: true }
    }
    case 'web.submit': {
      const pane = store.activePane()
      if (pane.kind !== 'web') {
        store.showToast('当前窗格不是网页', 'warn')
        return { ok: false, message: 'not a web pane' }
      }
      const result = await window.weave?.browser?.submit?.(pane.id, {
        selector: typeof args.selector === 'string' ? args.selector : undefined,
        index: typeof args.index === 'number' ? args.index : undefined,
      })
      if (!result?.ok) {
        store.showToast(result?.error ?? '提交失败', 'warn')
        return { ok: false, message: result?.error }
      }
      store.showToast('已提交表单')
      return { ok: true }
    }
    case 'app.settings': {
      store.setSettingsOpen(true)
      return { ok: true }
    }
    case 'web.reload': {
      const pane = store.activePane()
      if (pane.kind === 'web' && isElectron() && webviewReload(pane.id)) {
        return { ok: true }
      }
      if (pane.kind === 'web' && pane.web) {
        const key = pane.web.url
        store.updatePane(pane.id, { web: { ...pane.web, url: `${key}${key.includes('?') ? '&' : '?'}_=${Date.now()}` } })
      }
      return { ok: true }
    }
    case 'bookmark.add': {
      const location = store.activePane().location
      const label = location.kind === 'web' ? safeHost(location.url) : basename(location.path)
      /* 走 store 的公开方法 —— store.set 是私有的（它是内部状态通道，
       * 外部只该用 addBookmark 这类有名字的方法）。 */
      store.addBookmark(label, location)
      store.showToast(`已添加到快速访问：${label}`)
      return { ok: true }
    }
    case 'file.newFolder': {
      const pane = store.activePane()
      // 参数优先（助手 / MCP 直接给目录和名字），没有参数才走原来的输入框。
      const dir =
        typeof args.dir === 'string' && args.dir ? args.dir : (pane.files?.path ?? MOCK_ROOT)
      const name =
        typeof args.name === 'string' && args.name
          ? args.name
          : window.prompt('新建文件夹名称', '新建文件夹')
      if (!name) return { ok: false, message: 'user cancelled' }
      // 记录由动作层写：这里知道"建在哪个目录"，桥接层只知道结果。
      const result = await createFolder(dir, name, { record: false })
      if (result.ok) {
        if (result.path) {
          void recordUndoEntry(dir, {
            kind: 'newFolder',
            reversible: true,
            before: { parent: dir },
            after: { path: result.path, name },
          })
        }
        store.showToast(`已新建 ${name}（可在活动面板撤销）`)
        store.refresh()
      } else {
        store.showToast(result.error ?? '新建失败', 'warn')
      }
      return {
        ok: result.ok,
        message: result.error,
        // 实际发生了什么：交给 applyAction 和预演比对（ActionResult.divergence）。
        data: result.ok && result.path ? { changes: [{ kind: 'create', path: result.path }] } : undefined,
      }
    }
    case 'file.rename': {
      // 正常路径是打开批量重命名对话框，真正的改名逐项发生在 RenameDialog 里，
      // 撤销记录由 fs-bridge 统一写（那条路不经过动作表）。
      // 这里额外支持"直接给了目标路径与新名字"的调用（助手 / MCP），并显式记录。
      if (typeof args.path === 'string' && typeof args.name === 'string') {
        const result = await renameEntry(args.path, args.name, { record: false })
        if (result.ok && result.from && result.to) {
          void recordUndoEntry(dirOf(result.from), {
            kind: 'rename',
            reversible: true,
            before: { path: result.from, name: basename(result.from) },
            after: { path: result.to, name: basename(result.to) },
          })
          store.showToast(`已重命名为 ${args.name}（可在活动面板撤销）`)
          store.refresh()
        } else {
          store.showToast(result.error ?? '重命名失败', 'warn')
        }
        return {
          ok: result.ok,
          message: result.error,
          data:
            result.ok && result.from && result.to
              ? { changes: [{ kind: 'rename', from: result.from, to: result.to }] }
              : undefined,
        }
      }
      store.setRenameDialog(true)
      return { ok: true }
    }
    case 'file.alias': {
      /* 别名只改显示，不碰磁盘 —— 所以它没有"要预览的结果"，
       * 也不需要撤销记录（取消别名就等于撤销了）。 */
      /* 参数优先：助手 / MCP 会直接给 path；界面上则用当前选中项。
       * （和 file.rename 一样：动作表被调用时不一定带参数。） */
      const selected = store.context().selectedPaths
      const target = String(args.path ?? '') || selected[0] || ''
      if (!target) {
        store.showToast('先选中一个文件或文件夹', 'warn')
        return { ok: false, message: '需要文件路径' }
      }
      if (typeof args.alias === 'string' && args.alias.trim()) {
        const result = store.setAlias(target, args.alias)
        if (!result.ok) return { ok: false, message: result.message }
        store.showToast(`已起别名「${args.alias.trim()}」（真实路径不变）`)
        return { ok: true, data: { path: target, alias: args.alias.trim() } }
      }
      // 界面上走对话框
      store.setAliasTarget(target)
      return { ok: true }
    }
    case 'file.move': {
      const pane = store.activePane()
      const from = pane.files?.path ?? ''
      // 参数优先：助手 / MCP 会直接给 paths + dest；界面上则用当前选中项 + 输入框。
      const paths =
        Array.isArray(args.paths) && args.paths.length
          ? args.paths.map((item) => String(item))
          : store.context().selectedPaths
      const dest =
        typeof args.dest === 'string' && args.dest
          ? args.dest
          : window.prompt('移动到哪个目录？（输入完整路径）', from)
      if (!dest) return { ok: false, message: 'user cancelled' }
      const result = await moveEntries(paths, dest, { record: false })
      if (result.ok) {
        // 一个文件一条记录：撤销的粒度是"这个文件回到原位"。
        for (const item of result.moved ?? []) {
          void recordUndoEntry(dirOf(item.from), {
            kind: 'move',
            reversible: true,
            before: { from: item.from },
            after: { to: item.to },
          })
        }
        store.showToast(`已移动 ${result.moved?.length ?? 0} 项（可在活动面板撤销）`)
        store.refresh()
      } else {
        store.showToast(result.error ?? '移动失败', 'warn')
      }
      return {
        ok: result.ok,
        message: result.error,
        // 半途失败时 moved 里是"真的动过的那些"：偏差应该只报这部分，而不是笼统失败。
        data: {
          changes: (result.moved ?? []).map((item) => ({ kind: 'move', from: item.from, to: item.to })),
        },
      }
    }
    case 'file.delete': {
      const targets =
        Array.isArray(args.paths) && args.paths.length
          ? args.paths.map((item) => String(item))
          : store.context().selectedPaths
      if (!targets.length) {
        store.showToast('先选中要删除的项', 'warn')
        return { ok: false, message: 'no selection' }
      }
      const result = await trashEntries(targets, { record: false })
      if (result.ok) {
        // 删除记一条 reversible:false 的记录：回收站由系统持有，进程内还原不了。
        // 记下来是为了让用户知道"这件事发生过、去哪找回"，不是假装能撤销。
        if (result.trashed?.length) {
          void recordUndoEntry(dirOf(result.trashed[0]), {
            kind: 'delete',
            reversible: false,
            before: { paths: result.trashed },
            after: { trashed: true },
          })
        }
        store.showToast(`${result.message ?? '已移到回收站'}（不可撤销，去回收站还原）`)
        store.refresh()
      } else {
        store.showToast(result.error ?? '删除失败', 'warn')
      }
      return {
        ok: result.ok,
        message: result.error,
        data: {
          changes: (result.trashed ?? []).map((path) => ({ kind: 'delete', path })),
        },
      }
    }
    case 'edit.undo': {
      // 撤销最近一条可逆记录（读当前文件夹的 .folder/undo.log）。
      // 没有可撤销项时 store 会 toast 说明，不再假装撤了什么。
      const result = await store.undoLatest()
      return { ok: result.ok, message: result.message }
    }
    case 'app.activity':
      store.setActivityOpen(true)
      return { ok: true }
    case 'assistant.toggle':
      store.toggleAssistant()
      return { ok: true }
    case 'assistant.dock':
      store.setAssistantDock((args.dock as never) ?? 'bottom')
      return { ok: true }
    case 'assistant.send':
      await sendToAssistant(String(args.text ?? ''))
      return { ok: true }
    default:
      return { ok: true }
    }
  })()

  // 执行后把实际结果和用户看到的预演比一遍：有偏差就如实报告（偏差不等于失败）。
  const divergence = divergenceOf(preview, result)
  if (divergence.length) {
    store.showToast(`结果和预览不一致：${divergence[0]}`, 'warn')
  }
  return divergence.length ? { ...result, divergence } : result
}

function dirOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : path
}


/**
 * 一个动作作用在哪个路径上。
 *
 * 授权按目录生效，所以闸门必须知道目标路径；拿不到就返回 undefined，闸门会
 * 退回逐次确认（宁可多问一次，也不要越权）。
 */
function actionTargetPath(
  id: string,
  args: Record<string, unknown>,
  state: { panes: { id: string; kind: string; location: { kind: string; path?: string } }[]; activePaneId: string },
): string | undefined {
  for (const key of ['path', 'target', 'folder', 'to', 'from', 'location']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  // 移动/删除走的是 paths 数组：授权应该作用在这些项所在的目录上。
  if (Array.isArray(args.paths)) {
    const first = args.paths.find((item): item is string => typeof item === 'string' && Boolean(item))
    if (first) return dirOf(first)
  }
  const active = state.panes.find((pane) => pane.id === state.activePaneId)
  if (active?.location?.kind === 'file' && active.location.path) return active.location.path
  return undefined
}
function safeHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

async function sendToAssistant(text: string) {
  const messageId = `m${Date.now()}`
  store.pushMessage({ id: messageId, role: 'user', text, tools: [], artifacts: [] })
  const replyId = `m${Date.now()}-r`
  store.pushMessage({ id: replyId, role: 'assistant', text: '', tools: [], artifacts: [] })

  let acc = ''
  for await (const event of assistant.send(text)) {
    if (event.type === 'text') {
      acc += event.text
      store.updateMessage(replyId, { text: acc })
    } else if (event.type === 'tool' && event.tool) {
      const existing = store.getSnapshot().messages.find((m) => m.id === replyId)
      const tools = existing?.tools ?? []
      const index = tools.findIndex((t) => t.id === event.tool!.id)
      if (index >= 0) {
        const next = [...tools]
        next[index] = event.tool!
        store.updateMessage(replyId, { tools: next })
      } else {
        store.updateMessage(replyId, { tools: [...tools, event.tool!] })
      }
    } else if (event.type === 'artifact' && event.artifact) {
      const existing = store.getSnapshot().messages.find((m) => m.id === replyId)
      store.updateMessage(replyId, { artifacts: [...(existing?.artifacts ?? []), event.artifact!] })
    } else if (event.type === 'error') {
      store.updateMessage(replyId, { text: event.error ?? '出错' })
    }
  }
}

export default function App() {
  const state = useStoreSnapshot()
  // Permissions live in the store so the settings page and the action gate read
  // the same object. A local copy here is how they silently diverge.
  const permissions = state.permissions
  const [approvedDomains] = useState<string[]>([])
  const registry = useMemo(() => new ActionRegistry(), [])
  const theme = state.theme

  usePermissionsRef.current = permissions
  useApprovedDomainsRef.current = approvedDomains
  useGrantsRef.current = state.grants
  useRegistryRef.current = registry

  useEffect(() => {
    registry.register(...createActions(applyAction))
    // The command palette reads the same registry the menus and the assistant
    // use, so every registered action is reachable from the keyboard.
    ;(window as never as { __weaveRegistry?: ActionRegistry }).__weaveRegistry = registry
  }, [registry])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  // In Electron the panes must open a real directory, not the browser mock.
  useEffect(() => {
    if (!isElectron()) return
    void defaultRoot().then((root) => {
      if (root) store.openPath(root)
    })
  }, [])

  /**
   * Publish two functions for the main process.
   *
   * The MCP bridge lives in main, but the action table and the UI state live
   * here. Rather than duplicate either, main evaluates these on demand. This is
   * the seam that lets ANY MCP client drive the same actions a user clicks.
   */
  useEffect(() => {
    const target = window as unknown as {
      __weaveRunAction?: (action: string, args: Record<string, unknown>) => Promise<unknown>
      __weaveGetContext?: () => unknown
      __weavePreview?: (action: string, args: Record<string, unknown>) => Promise<unknown>
    }

    target.__weaveRunAction = async (action, args) => {
      try {
        return await applyAction(action, args ?? {})
      } catch (error) {
        return { ok: false, message: String((error as Error)?.message ?? error) }
      }
    }

    /**
     * 只算预演、不执行、不授权。
     *
     * 给验收脚本（tools/verify-ops-preview.mjs）和以后的"先看结果再决定"入口用：
     * 它和确认卡走同一个 validate + preview 实现，所以测的就是用户看到的那条路。
     */
    target.__weavePreview = async (action, args) => {
      try {
        const def = useRegistryRef.current?.get(action)
        if (!def) return { ok: false, error: `未知动作：${action}` }
        const input = args ?? {}
        const validation = def.validate ? def.validate(input, store.context()) : { enabled: true }
        const normalized = validation.normalized ?? input
        const preview = def.preview
          ? await def.preview(normalized, store.context())
          : { changes: [], warnings: [], unavailable: '这个动作没有预演。' }
        return { ok: true, validation, args: normalized, preview }
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error) }
      }
    }

    target.__weaveGetContext = () => {
      const snapshot = store.getSnapshot()
      return {
        activeTabId: snapshot.activeTabId,
        tabs: snapshot.tabs.map((tab) => ({
          id: tab.id,
          active: tab.id === snapshot.activeTabId,
          panes: tab.panes.map((pane) => ({
            id: pane.id,
            kind: pane.kind,
            active: pane.id === snapshot.activePaneId,
            location: pane.location,
            selected: pane.files?.selected ?? [],
          })),
        })),
        assistant: { open: snapshot.assistantOpen, dock: snapshot.assistantDock },
      }
    }

    // Hand a path back to the user: open its directory and select it. This is
    // how an external assistant says "here is the file I produced".
    ;(target as { __weaveReveal?: (path: string, select: boolean) => unknown }).__weaveReveal = (
      targetPath: string,
      select: boolean,
    ) => {
      const normalized = String(targetPath ?? '').replace(/\\/g, '/')
      if (!normalized) return { ok: false, message: '需要路径' }
      const index = normalized.lastIndexOf('/')
      const directory = index > 0 ? normalized.slice(0, index) : normalized
      const isDirectory = !/\.[a-z0-9]{1,8}$/i.test(normalized)

      store.openPath(isDirectory ? normalized : directory)
      if (!isDirectory && select) store.toggleSelection(normalized)
      return { ok: true, directory: isDirectory ? normalized : directory, selected: !isDirectory && select }
    }

    return () => {
      delete target.__weaveRunAction
      delete target.__weaveGetContext
      delete target.__weavePreview
      delete (target as { __weaveReveal?: unknown }).__weaveReveal
    }
  }, [])

  // Global shortcuts.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement
      const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA'

      // Shortcuts are data (see core/shortcuts.ts), so the palette and the
      // settings page show exactly what the app actually binds.
      const binding = matchShortcut(event, { typing })
      if (binding) {
        event.preventDefault()
        if (binding.id === 'palette.open') store.setCommandPalette(true)
        else if (binding.id === 'quick.open') store.setQuickSearch(!store.getSnapshot().quickSearchOpen)
        else if (binding.id === 'dialog.close') {
          if (store.getSnapshot().commandPaletteOpen) store.setCommandPalette(false)
          else if (store.getSnapshot().settingsOpen) store.setSettingsOpen(false)
        } else if (binding.id === 'tab.new') store.newTab()
        else if (binding.id === 'tab.close') store.closeTab(store.getSnapshot().activeTabId)
        else if (binding.id === 'tab.next') store.selectNextTab()
        else if (binding.id === 'pane.toggleMode') store.togglePaneMode()
        else if (binding.id === 'file.filter') {
          // Ctrl+F：在当前目录内过滤（拼音首字母也能筛）
          const pane = store.activePane()
          if (pane.kind === 'files') store.openPaneFilter(pane.id)
        } else if (binding.id === 'nav.up') {
          const pane = store.activePane()
          const current = pane.files?.path
          if (current) store.openPath(dirOf(current))
        } else void applyAction(binding.id, {})
        return
      }

      // Escape closes transient layers even when a shortcut is not registered.
      if (event.key === 'Escape') {
        const snapshot = store.getSnapshot()
        if (snapshot.commandPaletteOpen) store.setCommandPalette(false)
        else if (snapshot.settingsOpen) store.setSettingsOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const onOpenArtifact = useCallback((path: string) => {
    const dir = dirOf(path)
    store.openPath(dir)
    store.showToast(`已在文件窗格打开 ${basename(path)} 所在目录`)
  }, [])

  // A side-docked assistant plus the detail bar would leave the panes too
  // narrow to read, so the detail bar yields while the assistant is docked
  // beside them.

  return (
    <div className="app">
      <TitleBar
        theme={theme}
        onToggleTheme={() => store.setTheme(theme === 'dark' ? 'light' : 'dark')}
      />

      <div className="app__body">
        <NavTree />

        {/* A left-docked assistant sits between the navigation tree and the
            panes, which is what "bottom left corner" means visually. */}
        {state.assistantDock === 'left' && state.assistantOpen && (
          <AssistantPanel onOpenArtifact={onOpenArtifact} />
        )}

        <div className="app__center">
          <div className="app__body">
            <PaneGrid />
          </div>

          {state.assistantDock === 'bottom' && state.assistantOpen && (
            <AssistantPanel onOpenArtifact={onOpenArtifact} />
          )}
        </div>

        {state.assistantDock === 'right' && state.assistantOpen && (
          <AssistantPanel onOpenArtifact={onOpenArtifact} />
        )}

        {/* 右侧详情栏已移除：悬停预览覆盖了它的用途，把宽度还给窗格。 */}
      </div>

      {/* Floating assistant: a bottom-left card over the content.
          It is position:fixed, so it lives outside the flex body — otherwise it
          would take a slot in the layout and squeeze the panes. */}
      {state.assistantDock === 'float' && state.assistantOpen && (
        <AssistantPanel onOpenArtifact={onOpenArtifact} />
      )}

      <StatusBar
        assistantOpen={state.assistantOpen}
        onAssistantClick={() => store.toggleAssistant()}
        selectedCount={
          state.panes.find((pane) => pane.id === state.activePaneId)?.files?.selected?.length ?? 0
        }
        statuses={[
          {
            id: 'activity',
            label: '活动',
            tone: 'ok',
            title: '撤销与 AI 操作记录',
            onClick: () => store.toggleActivity(),
          },
          { id: 'knowledge', label: '知识库', tone: 'off' },
          { id: 'sites', label: '站点预热', tone: 'off' },
        ]}
        shortcutHint="Ctrl+J 助手"
      />

      {state.commandPaletteOpen && <CommandPalette />}
      <QuickSearch />
      <AliasDialog />
      <Suspense fallback={null}><SettingsDialog /></Suspense>

      {state.renameDialogOpen && (<Suspense fallback={null}><RenameDialog onClose={() => store.setRenameDialog(false)} /></Suspense>)}

      {/* Directory comparison + text diff: a floating panel, not a pane, so the
          two compared panes stay visible underneath it. */}
      <Suspense fallback={null}><ComparePanel /></Suspense>

      {/* 活动：撤销 + AI 审计。浮层，不占窗格；入口在状态栏「活动」。 */}
      {state.activityOpen && (<Suspense fallback={null}><ActivityPanel /></Suspense>)}
      {/* 耐久任务的角落面板：自己轮询、空队列不渲染，不需要 store 状态 */}
      <JobPanel />

      <ContextMenu />

      <ConfirmDialog />

      {state.toast && (
        <div className={`toast${state.toast.kind === 'warn' ? ' toast--warn' : ''}`}>{state.toast.text}</div>
      )}
    </div>
  )
}

// Refs keep the action closure stable while still reading current state.
const usePermissionsRef = { current: defaultPermissions() } as { current: PermissionState }
const useApprovedDomainsRef = { current: [] as string[] } as { current: string[] }
const useGrantsRef = { current: [] as readonly Grant[] } as { current: readonly Grant[] }
const useRegistryRef = { current: null as ActionRegistry | null }
