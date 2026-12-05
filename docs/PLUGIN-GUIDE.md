# Weave 插件开发指南

插件是**一个文件夹**，里面放一个 `plugin.json`。它可以贡献两种东西：

| 类型 | 作用 | 谁能用 |
|---|---|---|
| **能力插件**（`mcp`） | 提供工具 | 任何连到 Weave 的 AI 客户端 |
| **面板插件**（`panel`） | 提供一个界面 | 用户在 Weave 里打开 |

两者可以同时提供。

---

## 1. 目录结构

```
%APPDATA%\Weave\plugins\
  my-plugin\
    plugin.json        ← 必需
    server.mjs         ← 能力插件的 MCP 服务器
    panel.html         ← 面板插件的页面
```

`plugin.json` 的 `id` 必须与**文件夹名一致**。

---

## 2. 清单格式

```json
{
  "id": "csv-tools",
  "name": "CSV 工具",
  "version": "1.0.0",
  "description": "CSV 汇总能力",
  "enabled": true,
  "mcp": {
    "command": "node",
    "args": ["server.mjs"],
    "env": {}
  },
  "panel": {
    "title": "CSV 工具",
    "url": "panel.html"
  }
}
```

| 字段 | 必需 | 说明 |
|---|---|---|
| `id` | 是 | 小写字母/数字/`.`/`_`/`-`，长度 2–41，必须等于文件夹名 |
| `name` | 是 | 显示名 |
| `version` | 是 | 任意版本字符串 |
| `enabled` | 否 | 默认 `true` |
| `mcp` | 二选一 | `command` 必需，`args` 必须是数组 |
| `panel` | 二选一 | `title` 与 `url` 都必需 |

`mcp` 和 `panel` **至少要有一个**，否则清单校验失败。

---

## 3. 能力插件

### 3.1 协议

你的服务器是一个 **stdio MCP 服务器**：从 stdin 读一行一个 JSON-RPC，往 stdout 写一行一个 JSON。

必须实现：

| 方法 | 说明 |
|---|---|
| `initialize` | 返回 `protocolVersion`、`capabilities.tools`、`serverInfo` |
| `tools/list` | 返回工具列表 |
| `tools/call` | 执行工具 |

可选：`ping`。

### 3.2 最小实现

```js
import readline from 'node:readline'

const TOOLS = [{
  name: 'greet',
  description: '打个招呼',
  inputSchema: {
    type: 'object',
    properties: { who: { type: 'string' } },
    required: ['who'],
    additionalProperties: false,
  },
}]

const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')

readline.createInterface({ input: process.stdin, terminal: false }).on('line', (line) => {
  let req
  try { req = JSON.parse(line) } catch { return }
  if (req.id == null) return

  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'greet', version: '1.0.0' },
    }})
  } else if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } })
  } else if (req.method === 'tools/call') {
    const who = String(req.params?.arguments?.who ?? '世界')
    send({ jsonrpc: '2.0', id: req.id, result: {
      content: [{ type: 'text', text: `你好，${who}` }],
    }})
  } else {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } })
  }
})
```

### 3.3 工具名会被加命名空间

你在 `tools/list` 里叫 `greet`，Weave 对外暴露为：

```
weave_plugin_<你的id>_greet
```

例如 `id` 是 `csv-tools` → `weave_plugin_csv_tools_greet`（`.` 和 `-` 会变成 `_`）。

**这样做的好处**：插件永远无法遮蔽 Weave 内置工具。

### 3.4 关于 `node`

清单里写 `"command": "node"` 时，Weave 会用**自己的 Electron 运行时**代替（`ELECTRON_RUN_AS_NODE`），
所以插件不要求用户单独安装 Node。

要指定别的解释器，直接写绝对路径。

---

## 4. 面板插件

`panel.url` 是相对于插件目录的路径。Weave 在独立的 `<webview>` 里加载它，
使用独立分区 `persist:weave-plugin-panel`。

面板**能做什么**：
- 自己的 HTML/CSS/JS
- `localStorage`（独立作用域）

面板**不能做什么**：
- 访问 Weave 的内部状态或文件系统
- 拿到 Node 权限

样式上可以复用 Weave 的主题变量：

```css
body {
  background: var(--wg-bg-sunken, #0f1114);
  color: var(--wg-text, #e6e9ef);
}
```

可用变量：`--wg-bg`、`--wg-bg-raised`、`--wg-bg-sunken`、`--wg-border`、`--wg-text`、`--wg-text-dim`、`--wg-text-faint`、`--wg-accent`。

---

## 5. 安全模型

插件不是可信代码，Weave 也不假装它是。

| 边界 | 做法 |
|---|---|
| 进程隔离 | 能力插件是**独立进程**，崩了不会拖垮 Weave |
| 权限 | 插件进程拿不到 Weave 的 Electron API |
| 命名空间 | 工具名带前缀，不能遮蔽内置工具 |
| 面板 | 独立 webview、独立分区、无 Node、无 preload |
| 文件访问 | 面板只能加载**插件目录内**的 `file://`，其他本地文件仍被拦 |

> 插件仍然是本机可执行代码。装之前看一眼 `plugin.json` 和它的服务器脚本 ——
> 这和装任何本地软件是一样的道理。

---

## 6. 调试

1. 把插件目录放进 `%APPDATA%\Weave\plugins\`
2. 打开 Weave → 助手面板 → 插件页
3. 检查：是否列出、是否标为有效、工具数是否正确
4. 停用再启用 = 重启该插件进程
5. 插件服务器往 **stderr** 写的内容会出现在 Weave 主进程日志里

清单校验失败时，插件页会显示具体错误（缺字段、id 与目录名不符等）。

---

## 7. 示例

仓库里有两个可直接用的例子：

```
weave/examples/plugins/csv-tools/     ← 能力插件：CSV 汇总
weave/examples/plugins/notes-panel/   ← 面板插件：便签
```

复制到 `%APPDATA%\Weave\plugins\` 即可。
