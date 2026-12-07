# Weave 示例扩展

由 `node tools/create-extension.mjs weave-demo` 生成的最小 Weave 扩展。

## 这是什么

一份**声明**，不是一段代码：`extension.json` 的 `ai` 段说明"装到哪里、
按哪种格式写"，Weave 负责真正把它接进对应的 AI 工具。改格式不用改 Weave。

字段：

| 字段 | 作用 |
| --- | --- |
| `id` | 扩展标识，同时是安装目录名（只能字母/数字/点/下划线/连字符） |
| `name` / `version` / `description` | 展示与版本判断 |
| `ai.format` | 写入格式：json-mcpServers / json-opencode / toml-codex / dsh-bundle |
| `ai.paths` | 目标配置文件路径（支持 `~` 与 `%VAR%`），按顺序取第一个存在的 |
| `ai.restart` | 装完要重启什么，给用户看的那句话 |

## 打包

```bash
node tools/pack-extension.mjs examples/extensions/weave-demo
```

产出 `examples/extensions/weave-demo-0.1.0.weave-ext.json`，内含内容 SHA-256。把它放到任何静态服务器 /
raw URL 上即可分发。

## 安装

Weave → 设置 → AI → 插件市场 → 粘贴包地址。安装侧会先校验：包内声明的
SHA-256 与实际内容不符就拒绝，不会写半份扩展。

## 改什么

- 换目标工具：改 `extension.json` 的 `ai.format` / `ai.paths`。
- 加文件（图标、说明、脚本）：直接放进本目录，重新打包即可 —— 整目录都会进包。
