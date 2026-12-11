// 由 tools/gen-contract.mjs 生成，不要手改。
// 源文件：contract/operations.json。改契约后运行：node tools/gen-contract.mjs

import type { Risk } from '../types'

/** 动作在界面上出现的位置。 */
export type ActionSurface = 'menu' | 'context' | 'toolbar' | 'palette'

/** 全部界面位置，外加 MCP（工具面不是界面，但同样是一个入口）。 */
export type Surface = ActionSurface | 'mcp'

/** JSON Schema 片段：契约里的参数形状，交给 MCP 工具定义与调用方使用。 */
export type JsonSchema = Record<string, unknown>

/** 契约里的 op 元数据：这个操作是什么入口、读还是写、是否必须先问用户。 */
export interface OperationOpMeta {
  kind: 'action' | 'mcp'
  /** MCP 工具的业务域，例如 files / knowledge / browser。 */
  domain?: string
  /** 只读工具不需要用户确认；weave_policy 会把它原样告诉调用方。 */
  readOnly?: boolean
  /** 高风险工具必须走应用内的确认卡。 */
  needsConfirmation?: boolean
}

export interface OperationMeta {
  id: OperationId
  title: string
  risk: Risk
  keywords?: string[]
  surfaces?: Surface[]
  args: JsonSchema
  /** MCP 工具的说明；动作没有这一项（标题已经很短）。 */
  description?: string
  op: OperationOpMeta
}

/** 契约里出现过的全部操作 id：动作 id 与 MCP 工具名共用这一个命名空间。 */
export type OperationId =
  | 'nav.go'
  | 'nav.back'
  | 'nav.forward'
  | 'tab.new'
  | 'tab.close'
  | 'tab.next'
  | 'pane.split'
  | 'pane.close'
  | 'pane.focus'
  | 'pane.compare'
  | 'file.open'
  | 'file.openWeb'
  | 'web.open'
  | 'web.fill'
  | 'web.submit'
  | 'app.settings'
  | 'app.activity'
  | 'web.reload'
  | 'bookmark.add'
  | 'edit.undo'
  | 'file.newFolder'
  | 'file.rename'
  | 'file.move'
  | 'file.delete'
  | 'assistant.toggle'
  | 'assistant.dock'
  | 'assistant.send'
  | 'weave_get_context'
  | 'weave_list_dir'
  | 'weave_read_file'
  | 'weave_folder_init'
  | 'weave_folder_status'
  | 'weave_folder_record'
  | 'weave_folder_search'
  | 'weave_folder_verify'
  | 'weave_folder_scan'
  | 'weave_folder_watch'
  | 'weave_adapters_list'
  | 'weave_ingest_url'
  | 'weave_folder_docs'
  | 'weave_index_build'
  | 'weave_index_search'
  | 'weave_browser_open'
  | 'weave_browser_snapshot'
  | 'weave_browser_extract'
  | 'weave_browser_table'
  | 'weave_browser_save'
  | 'weave_run_action'
  | 'weave_reveal'
  | 'weave_policy'
  | 'weave_rules_list'
  | 'weave_rules_save'
  | 'weave_rules_run'
  | 'weave_fill_form'
  | 'weave_submit_form'
  | 'weave_audit_recent'
  | 'weave_folder_profile'
  | 'weave_folder_duplicates'
  | 'weave_folder_suggest'
  | 'file.alias'

/** 动作表里的 id（可由界面/助手/MCP 的 weave_run_action 调用的那一半）。 */
export type ActionId =
  | 'nav.go'
  | 'nav.back'
  | 'nav.forward'
  | 'tab.new'
  | 'tab.close'
  | 'tab.next'
  | 'pane.split'
  | 'pane.close'
  | 'pane.focus'
  | 'pane.compare'
  | 'file.open'
  | 'file.openWeb'
  | 'web.open'
  | 'web.fill'
  | 'web.submit'
  | 'app.settings'
  | 'app.activity'
  | 'web.reload'
  | 'bookmark.add'
  | 'edit.undo'
  | 'file.newFolder'
  | 'file.rename'
  | 'file.move'
  | 'file.delete'
  | 'assistant.toggle'
  | 'assistant.dock'
  | 'assistant.send'
  | 'file.alias'

/** 动作契约，保持契约里的声明顺序（ActionRegistry 按它注册）。 */
export const ACTION_OPERATIONS: ReadonlyArray<OperationMeta & { id: ActionId }> = [
  {
    "id": "nav.go",
    "title": "转到",
    "risk": "read",
    "keywords": [
      "go",
      "navigate",
      "open",
      "跳转"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "location": {
          "type": "string",
          "description": "目标路径或网址"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "nav.back",
    "title": "后退",
    "risk": "view",
    "keywords": [
      "back",
      "后退"
    ],
    "surfaces": [
      "menu",
      "toolbar",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "nav.forward",
    "title": "前进",
    "risk": "view",
    "keywords": [
      "forward",
      "前进"
    ],
    "surfaces": [
      "menu",
      "toolbar",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "tab.new",
    "title": "新建标签页",
    "risk": "view",
    "keywords": [
      "tab",
      "new",
      "标签页",
      "新建"
    ],
    "surfaces": [
      "menu",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "tab.close",
    "title": "关闭标签页",
    "risk": "view",
    "keywords": [
      "tab",
      "close",
      "标签页",
      "关闭"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "tabId": {
          "type": "string",
          "description": "标签页 id，缺省为当前标签页"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "tab.next",
    "title": "下一个标签页",
    "risk": "view",
    "keywords": [
      "tab",
      "next",
      "标签页"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "pane.split",
    "title": "分栏",
    "risk": "view",
    "keywords": [
      "split",
      "分栏",
      "pane"
    ],
    "surfaces": [
      "menu",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "pane.close",
    "title": "关闭窗格",
    "risk": "view",
    "keywords": [
      "close",
      "关闭"
    ],
    "surfaces": [
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "paneId": {
          "type": "string",
          "description": "窗格 id，缺省为活动窗格"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "pane.focus",
    "title": "聚焦窗格",
    "risk": "view",
    "keywords": [
      "focus",
      "聚焦"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "paneId": {
          "type": "string",
          "description": "窗格 id"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "pane.compare",
    "title": "对比两个窗格的目录",
    "risk": "read",
    "keywords": [
      "compare",
      "diff",
      "对比",
      "差异",
      "目录对比"
    ],
    "surfaces": [
      "menu",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "left": {
          "type": "string",
          "description": "左侧目录的绝对路径"
        },
        "right": {
          "type": "string",
          "description": "右侧目录的绝对路径"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "file.open",
    "title": "在窗格中打开",
    "risk": "view",
    "keywords": [
      "open",
      "打开",
      "file"
    ],
    "surfaces": [
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "要打开的绝对路径"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "file.openWeb",
    "title": "在窗格中打开网站",
    "risk": "view",
    "keywords": [
      "website",
      "url",
      "网站",
      "网页"
    ],
    "surfaces": [
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "网站快捷方式（.url）的绝对路径"
        },
        "url": {
          "type": "string",
          "description": "直接给网址"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "web.open",
    "title": "打开网站",
    "risk": "view",
    "keywords": [
      "web",
      "site",
      "网站",
      "url"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "url": {
          "type": "string",
          "description": "http(s) 地址"
        }
      },
      "required": [
        "url"
      ],
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "web.fill",
    "title": "填写网页表单",
    "risk": "view",
    "keywords": [
      "fill",
      "form",
      "填写",
      "表单"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "fields": {
          "type": "array",
          "items": {
            "type": "object"
          },
          "description": "[{ selector? | index?, value }]"
        },
        "paneId": {
          "type": "string",
          "description": "网站窗格 id"
        }
      },
      "required": [
        "fields"
      ],
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "web.submit",
    "title": "提交网页表单",
    "risk": "submit",
    "keywords": [
      "submit",
      "form",
      "提交",
      "表单",
      "支付"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "selector": {
          "type": "string",
          "description": "提交控件选择器"
        },
        "index": {
          "type": "number",
          "description": "快照序号"
        },
        "paneId": {
          "type": "string",
          "description": "网站窗格 id"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "app.settings",
    "title": "打开设置",
    "risk": "view",
    "keywords": [
      "settings",
      "设置",
      "偏好",
      "快捷键"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "app.activity",
    "title": "打开活动面板（撤销 / AI 审计）",
    "risk": "view",
    "keywords": [
      "activity",
      "活动",
      "审计",
      "audit",
      "撤销",
      "undo",
      "历史"
    ],
    "surfaces": [
      "menu",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "web.reload",
    "title": "刷新网页",
    "risk": "view",
    "keywords": [
      "reload",
      "refresh",
      "刷新"
    ],
    "surfaces": [
      "menu",
      "toolbar",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "bookmark.add",
    "title": "添加到快速访问",
    "risk": "organize",
    "keywords": [
      "bookmark",
      "favorite",
      "收藏",
      "快速访问"
    ],
    "surfaces": [
      "menu",
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "edit.undo",
    "title": "撤销",
    "risk": "organize",
    "keywords": [
      "undo",
      "撤销",
      "回退",
      "撤销上一步",
      "ctrl+z"
    ],
    "surfaces": [
      "menu",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "file.newFolder",
    "title": "新建文件夹",
    "risk": "create",
    "keywords": [
      "new folder",
      "mkdir",
      "新建文件夹"
    ],
    "surfaces": [
      "menu",
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "dir": {
          "type": "string",
          "description": "在哪个目录里新建（绝对路径）"
        },
        "name": {
          "type": "string",
          "description": "新文件夹名称"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "file.rename",
    "title": "批量重命名",
    "risk": "move",
    "keywords": [
      "rename",
      "重命名"
    ],
    "surfaces": [
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "要重命名的项的绝对路径"
        },
        "name": {
          "type": "string",
          "description": "新名称"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "file.move",
    "title": "移动到",
    "risk": "move",
    "keywords": [
      "move",
      "移动"
    ],
    "surfaces": [
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "paths": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "要移动的项的绝对路径"
        },
        "dest": {
          "type": "string",
          "description": "目标目录的绝对路径"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "file.delete",
    "title": "移到回收站",
    "risk": "delete",
    "keywords": [
      "delete",
      "删除",
      "回收站"
    ],
    "surfaces": [
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "paths": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "要移到回收站的项的绝对路径，缺省为当前选中项"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "assistant.toggle",
    "title": "显示/隐藏助手面板",
    "risk": "view",
    "keywords": [
      "assistant",
      "dsh",
      "ai",
      "助手"
    ],
    "surfaces": [
      "menu",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "assistant.dock",
    "title": "改变助手面板停靠位置",
    "risk": "organize",
    "keywords": [
      "dock",
      "停靠",
      "panel"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "dock": {
          "type": "string",
          "enum": [
            "bottom",
            "left",
            "right",
            "float"
          ],
          "description": "停靠位置"
        }
      },
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "assistant.send",
    "title": "向 DSH 发送消息",
    "risk": "view",
    "keywords": [
      "send",
      "发送",
      "ask",
      "chat"
    ],
    "surfaces": [
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "text": {
          "type": "string",
          "description": "发给助手的话"
        }
      },
      "required": [
        "text"
      ],
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
  {
    "id": "file.alias",
    "title": "给文件起别名",
    "risk": "organize",
    "keywords": [
      "alias",
      "别名",
      "起名"
    ],
    "surfaces": [
      "context",
      "palette"
    ],
    "args": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "要起别名的项的绝对路径"
        },
        "alias": {
          "type": "string",
          "description": "别名（更好记的名字）"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    },
    "op": {
      "kind": "action"
    }
  },
]

/** 全部操作 id 的常量表（含 MCP 工具名），方便不引入契约的地方做白名单校验。 */
export const OPERATION_IDS = [
  'nav.go',
  'nav.back',
  'nav.forward',
  'tab.new',
  'tab.close',
  'tab.next',
  'pane.split',
  'pane.close',
  'pane.focus',
  'pane.compare',
  'file.open',
  'file.openWeb',
  'web.open',
  'web.fill',
  'web.submit',
  'app.settings',
  'app.activity',
  'web.reload',
  'bookmark.add',
  'edit.undo',
  'file.newFolder',
  'file.rename',
  'file.move',
  'file.delete',
  'assistant.toggle',
  'assistant.dock',
  'assistant.send',
  'weave_get_context',
  'weave_list_dir',
  'weave_read_file',
  'weave_folder_init',
  'weave_folder_status',
  'weave_folder_record',
  'weave_folder_search',
  'weave_folder_verify',
  'weave_folder_scan',
  'weave_folder_watch',
  'weave_adapters_list',
  'weave_ingest_url',
  'weave_folder_docs',
  'weave_index_build',
  'weave_index_search',
  'weave_browser_open',
  'weave_browser_snapshot',
  'weave_browser_extract',
  'weave_browser_table',
  'weave_browser_save',
  'weave_run_action',
  'weave_reveal',
  'weave_policy',
  'weave_rules_list',
  'weave_rules_save',
  'weave_rules_run',
  'weave_fill_form',
  'weave_submit_form',
  'weave_audit_recent',
  'weave_folder_profile',
  'weave_folder_duplicates',
  'weave_folder_suggest',
  'file.alias',
] as const

/** 动作 id 的常量表。 */
export const ACTION_IDS = [
  'nav.go',
  'nav.back',
  'nav.forward',
  'tab.new',
  'tab.close',
  'tab.next',
  'pane.split',
  'pane.close',
  'pane.focus',
  'pane.compare',
  'file.open',
  'file.openWeb',
  'web.open',
  'web.fill',
  'web.submit',
  'app.settings',
  'app.activity',
  'web.reload',
  'bookmark.add',
  'edit.undo',
  'file.newFolder',
  'file.rename',
  'file.move',
  'file.delete',
  'assistant.toggle',
  'assistant.dock',
  'assistant.send',
  'file.alias',
] as const
