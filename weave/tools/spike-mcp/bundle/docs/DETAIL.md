# Weave 本地工具（P0.3 验证）

这是一个**只做连通性验证**的配置型 bundle：它把 `@deepseek-ai/dsh-mcp-client` 接上一个本地
stdio MCP 服务器（`weave/tools/spike-mcp/server.mjs`），用来证明 DSH 能连接 Weave 提供的 MCP 服务。

## 暴露的工具

| 工具 | 作用 |
|---|---|
| `weave_ping` | 健康检查，返回 PID 与工作目录 |
| `weave_list_dir` | 列出一个真实目录 |
| `weave_read_file` | 读取一个真实文本文件 |
| `weave_get_context` | 返回 Weave 界面上下文（原型占位） |

## 这不是产品形态

真实产品里这些工具会由 Weave 主进程提供，覆盖文件域、浏览器域与动作表。这里只验证链路。
