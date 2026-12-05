# 便签 Slot 插件（示例）

这个目录演示 Weave 插件的 v2 形态：**manifest 声明 + 宿主内置 Slot 组件**。

`plugin.json`：

```json
{
  "id": "notes-panel",
  "ui": { "slots": [{ "name": "sidebar.bottom", "entry": "slots/notes.js" }] }
}
```

- `name` 是宿主已经提供的 Slot（第一版清单：`pane.toolbar.actions`、`pane.empty`、
  `sidebar.bottom`、`statusbar.right`、`assistant.tabs`、`settings.sections`、
  `detailbar.sections`）。
- `entry` 是宿主内置组件表（`weave/src/core/slot-providers.ts` 的
  `BUILTIN_SLOT_ENTRIES`）里的键。当前只内置了 `slots/notes.js`（侧栏底部便签入口）。

**第一版不动态加载外部 JS。** 顶级 CSP 很严格，在宿主窗口里执行第三方代码需要沙箱，
这一版没有做。因此插件只能"声明启用"某个宿主已内置的贡献，不能带自己的组件代码。
真正的第三方 Slot 插件需要动态模块加载 + 沙箱，属于后续版本。

`panel.html` 只是**旧宿主兼容页**：旧版 Weave 只认 `panel`，会把它放进 webview。独立文档
拿不到宿主的主题 token，看起来像外挂，这正是 v2 把界面挪进宿主 React 树的原因。
