// 由 tools/gen-contract.mjs 生成，不要手改。
// 源文件：contract/operations.json。改契约后运行：node tools/gen-contract.mjs

'use strict'

/** MCP 工具定义：mcp-tools.cjs 直接 require 这一份，不再手写第二遍。 */
const TOOLS = [
  {
    "name": "weave_get_context",
    "description": "当前 Weave 界面状态：标签页、各窗格位置与类型、活动窗格、选中项、打开的网页。",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "weave_list_dir",
    "description": "列出一个目录的直接子项。路径必须落在 Weave 允许浏览的根目录内。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "绝对路径"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_read_file",
    "description": "读取一个 UTF-8 文本文件的内容（有大小上限）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "绝对路径"
        },
        "limit": {
          "type": "number",
          "description": "最多返回字节数，默认 200000"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_init",
    "description": "为一个文件夹建立自带的本地知识库（在该文件夹内写 .folder/：事件日志、schema 版本、投影缓存）。这是文件夹自带的索引，不依赖任何 AI 产品：建完以后任何 MCP 客户端都能读它，卸载 Weave 也不会丢。路径必须是绝对路径且落在允许浏览的根目录内。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_status",
    "description": "查询一个文件夹自带知识库的状态：是否已建库、schema 版本、日志头 seq、Merkle 根、各类事件计数。这是文件夹自带的索引，不依赖任何 AI 产品。数据全部现场从事件日志重算，不是读缓存。未建库时返回 initialized:false 和提示，不报错。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_record",
    "description": "往文件夹自带的知识库追加一条事件（如 file.created / file.updated / file.deleted / file.moved，或你自己的业务事件类型）。这是文件夹自带的索引，不依赖任何 AI 产品。事件进哈希链，事后可校验有没有被改过。目录未建库时会自动建库。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "type": {
          "type": "string",
          "description": "事件类型，例如 file.created"
        },
        "payload": {
          "type": "object",
          "description": "事件内容对象，原样进哈希；file.* 事件常用 { path, size, mtime }",
          "additionalProperties": true
        }
      },
      "required": [
        "path",
        "type"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_search",
    "description": "在文件夹自带的知识库里按路径子串检索（大小写不敏感）。这是文件夹自带的索引，不依赖任何 AI 产品，也不联网。默认过滤已删除项（tombstone），includeDeleted:true 可以看到历史。检索读的是投影缓存，缓存只由\"通过链校验的重建\"写出；要确认历史没被改过，用 weave_folder_verify。未建库时返回空结果和提示，不报错。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "query": {
          "type": "string",
          "description": "检索词（匹配文件路径子串）"
        },
        "includeDeleted": {
          "type": "boolean",
          "description": "是否包含已删除项的 tombstone，默认 false"
        }
      },
      "required": [
        "path",
        "query"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_verify",
    "description": "校验文件夹知识库的事件哈希链：返回 ok、事件数、日志头 seq 与 Merkle 根；断裂时给出 brokenAt（第几条）与 reason（unparsable / shape / seq / payloadHash / prevHash）。这是文件夹自带的索引，不依赖任何 AI 产品：纯本地算法，不需要密钥、不联网，用来发现历史被人改过或被截断。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_scan",
    "description": "扫描文件夹，把磁盘上新增 / 修改 / 消失的文件差异写进该文件夹自带的知识库（事件日志 + 可检索投影），返回 created / updated / deleted / unchanged 计数。这是文件夹自带的索引，不依赖任何 AI 产品。幂等：没有变化时不写任何事件；删除只记 tombstone，不物理删文件。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "maxEntries": {
          "type": "number",
          "description": "单次扫描的条目上限，默认 20000"
        },
        "extractText": {
          "type": "boolean",
          "description": "可选：同时抽取文本正文写 file.content 事件（每文件最多 8KB，跳过 1MB 以上与二进制文件），默认 false。全文索引需要它"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_watch",
    "description": "打开或关闭一个文件夹的轮询监视：默认每 5 秒比对一次文件 size + mtime，有变化就自动扫描一次。这是文件夹自带的索引，不依赖任何 AI 产品。刻意不用 fs.watch —— 网络盘与 OneDrive 的 watcher 会漏事件甚至静默失效，定时比对慢几秒但不会骗人。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "enabled": {
          "type": "boolean",
          "description": "true 打开、false 关闭，默认 true"
        },
        "intervalMs": {
          "type": "number",
          "description": "轮询间隔毫秒数，默认 5000"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_adapters_list",
    "description": "列出云文档适配器（规则包）：id、名称、match 通配符、抽取方式与来源。规则包是 JSON 文件：内置在 examples/adapters，用户可在 <Documents>/Weave/adapters 用同名 id 覆盖内置；改规则不用重启应用。",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "weave_ingest_url",
    "description": "把一个网页文档摄入到文件夹自带的知识库：导航到 url → 人机验证检测 → 按适配器抽取正文 → 切成 ≤1200 字符的 chunk → 写 doc.ingested 事件。检测到人机验证或登录墙时返回 needs-human，绝不尝试绕过；正文内容哈希未变时幂等返回 unchanged:true，不写新事件；抽不到正文时返回 empty-extract 并说明。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "知识库文件夹的绝对路径"
        },
        "url": {
          "type": "string",
          "description": "网页文档的 http(s) 地址"
        },
        "adapterId": {
          "type": "string",
          "description": "可选，强制使用某个适配器 id"
        },
        "settleMs": {
          "type": "number",
          "description": "导航后等待渲染的毫秒数（默认用规则包的 settleMs）"
        }
      },
      "required": [
        "path",
        "url"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_docs",
    "description": "列出一个文件夹已经摄入的云文档：每个 URL 的标题、适配器、chunk 数、版本与最后更新时间。数据从事件日志里的 doc.ingested 事件现场折叠，不是另存一份索引；未建库时返回空列表和提示，不报错。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_index_build",
    "description": "为文件夹建全文倒排索引（.folder/index.json）：把事件日志里的 file.content 正文与 doc.ingested 文档 chunk 折成「term → 文档」的倒排表，返回 docCount / termCount。中文按二元组切分，不分词也能召回（搜「城市」能命中含「城市夜景」的文档）；英文按整词 + 二元组双路。这是文件夹自带的索引，不依赖任何 AI 产品、不联网；索引只是派生物，删掉即可重建，事件日志始终是唯一权威。只折水位线之前的事件；没抽过正文时索引会是空的（用 weave_folder_scan 的 extractText:true 或 weave_ingest_url 先产出正文）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "extractText": {
          "type": "boolean",
          "description": "可选：建索引前先扫描并抽取正文（每文件最多 8KB、跳过 1MB 以上与二进制文件），默认 false"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_index_search",
    "description": "在文件夹的全文倒排索引里按内容检索（不是按路径），返回命中文档的 path/url、score 与命中位置前后各 60 字符的 snippet。中文用二元组召回（搜「城市」能命中含「城市夜景」的文档，与拼音匹配是两件事）；英文按整词与二元组双路召回。索引不存在时会先建，落后于事件日志时会先增量补齐。这是文件夹自带的索引，不依赖任何 AI 产品，也不联网。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "query": {
          "type": "string",
          "description": "检索词（中文/英文，可混排）"
        },
        "limit": {
          "type": "number",
          "description": "最多返回条数，默认 20"
        }
      },
      "required": [
        "path",
        "query"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_browser_open",
    "description": "在 Weave 的网站窗格里打开一个网址（可指定窗格；不指定则用活动窗格）。受域名策略约束。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "url": {
          "type": "string",
          "description": "http(s) 地址"
        },
        "paneId": {
          "type": "string",
          "description": "可选，目标窗格 id"
        }
      },
      "required": [
        "url"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_browser_snapshot",
    "description": "读取当前网页的语义快照：标题、正文摘要与带序号的可见可交互元素。比原始 DOM 小两个数量级。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "paneId": {
          "type": "string",
          "description": "可选，窗格 id"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "weave_browser_extract",
    "description": "按 CSS 选择器从当前网页抽取重复元素为结构化记录。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "root": {
          "type": "string",
          "description": "每条记录的根选择器"
        },
        "fields": {
          "type": "object",
          "description": "字段名 -> { selector?, attr? }",
          "additionalProperties": true
        },
        "limit": {
          "type": "number"
        },
        "paneId": {
          "type": "string"
        }
      },
      "required": [
        "root",
        "fields"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_browser_table",
    "description": "把当前网页上的表格抽成表头与行。不指定选择器时挑行数最多的表。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "selector": {
          "type": "string",
          "description": "可选，表格选择器"
        },
        "paneId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "weave_browser_save",
    "description": "把当前网页（html 或 text）保存成工作区文件，落在 <Documents>/Weave/data/<host>/ 下。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": {
          "type": "string",
          "enum": [
            "html",
            "text"
          ],
          "description": "默认 text"
        },
        "name": {
          "type": "string",
          "description": "文件名前缀"
        },
        "paneId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "weave_run_action",
    "description": "按 id 执行 Weave 动作表里的动作。AI 与用户点击走同一张表，因此能力完全一致。高风险动作需要用户确认。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "description": "动作 id，例如 pane.split"
        },
        "args": {
          "type": "object",
          "description": "动作参数",
          "additionalProperties": true
        }
      },
      "required": [
        "action"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_reveal",
    "description": "在 Weave 里定位一个文件：打开它所在的目录并选中它。用于把 AI 产出的结果交还给用户。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件或目录的绝对路径"
        },
        "select": {
          "type": "boolean",
          "description": "是否同时选中，默认 true"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_policy",
    "description": "读取 Weave 当前的权限与域名策略，让调用方知道哪些操作被允许。",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "weave_rules_list",
    "description": "列出已保存的抓取规则。规则是用户可见的 JSON 文件，可读、可改、可 diff。",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "weave_rules_save",
    "description": "保存一条抓取规则。规则文件化是关键：站点改版时改 JSON 而不是改代码，AI 能读能改，用户能 diff。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "rule": {
          "type": "object",
          "description": "{ id, name, url, extract: {kind:\"table\"} | {kind:\"records\", root, fields}, output: {format:\"csv\"|\"jsonl\", name} }",
          "additionalProperties": true
        }
      },
      "required": [
        "rule"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_rules_run",
    "description": "执行一条抓取规则：导航 → 抽取 → 序列化 → 落盘 → 写审计日志。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "description": "规则 id"
        },
        "paneId": {
          "type": "string",
          "description": "可选，指定网站窗格"
        },
        "settleMs": {
          "type": "number",
          "description": "导航后等待毫秒数，默认 1500"
        }
      },
      "required": [
        "id"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_fill_form",
    "description": "批量填写当前网页的表单字段。用快照里的序号或 CSS 选择器定位。不会提交。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "fields": {
          "type": "array",
          "description": "[{ selector? | index?, value }]",
          "items": {
            "type": "object",
            "additionalProperties": true
          }
        },
        "paneId": {
          "type": "string"
        }
      },
      "required": [
        "fields"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_submit_form",
    "description": "提交当前网页的表单。属于高风险动作，会在 Weave 里弹出确认卡，由用户决定；AI 无法绕过。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "selector": {
          "type": "string",
          "description": "可选，提交控件选择器"
        },
        "index": {
          "type": "number",
          "description": "可选，快照序号"
        },
        "paneId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "weave_audit_recent",
    "description": "读取最近的审计记录：谁在何时对哪个目标做了什么、结果如何。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "limit": {
          "type": "number",
          "description": "默认 20"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_profile",
    "description": "读一个文件夹的整体画像：文件数、目录数、总体积、文件类型分布、体积最大的几个文件、扩展名集中度、30 天内改动比例、重复组数与浪费的空间，以及目录最大深度。目的是让 AI 一眼看清\"这个文件夹里有什么、多大、多乱\"，不用自己逐项统计。不修改任何文件。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "maxDepth": {
          "type": "number",
          "description": "遍历的最大层级，默认 4"
        },
        "maxEntries": {
          "type": "number",
          "description": "最多遍历多少个条目，默认 20000"
        },
        "includeHidden": {
          "type": "boolean",
          "description": "是否包含以点开头的隐藏文件与目录，默认 false"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_duplicates",
    "description": "按内容哈希找重复文件：先按文件大小分桶，只对同大小的算 SHA-256，所以大目录也很快。返回每组的路径、份数、可释放空间，按浪费空间降序。删除哪一份必须让用户决定 —— 这个工具只报告，不动文件。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "maxDepth": {
          "type": "number",
          "description": "遍历的最大层级，默认 4"
        },
        "maxEntries": {
          "type": "number",
          "description": "最多遍历多少个条目，默认 20000"
        },
        "includeHidden": {
          "type": "boolean",
          "description": "是否包含隐藏文件与目录，默认 false"
        },
        "limit": {
          "type": "number",
          "description": "最多返回多少组重复，默认 50"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "weave_folder_suggest",
    "description": "基于文件夹画像给出整理建议：重复文件、临时文件堆积、目录过深、长期未动的归档候选、体积过大需要拆分。每条建议都带依据（哪几个数字得出的）和可逆性说明，并附上完整画像。**只给方案，不动手** —— 真要整理请走动作表，让用户在确认卡里批准。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "文件夹的绝对路径"
        },
        "maxDepth": {
          "type": "number",
          "description": "遍历的最大层级，默认 4"
        },
        "maxEntries": {
          "type": "number",
          "description": "最多遍历多少个条目，默认 20000"
        },
        "includeHidden": {
          "type": "boolean",
          "description": "是否包含隐藏文件与目录，默认 false"
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  }
]

/** 不需要用户确认的只读工具（weave_policy 原样告诉调用方）。 */
const READ_ONLY_TOOLS = [
  "weave_get_context",
  "weave_list_dir",
  "weave_read_file",
  "weave_folder_status",
  "weave_folder_search",
  "weave_folder_verify",
  "weave_adapters_list",
  "weave_folder_docs",
  "weave_browser_snapshot",
  "weave_browser_extract",
  "weave_browser_table",
  "weave_policy",
  "weave_folder_profile",
  "weave_folder_duplicates",
  "weave_folder_suggest"
]

/** 必须走应用内确认卡的工具。 */
const CONFIRMATION_TOOLS = [
  "weave_run_action"
]

const TOOL_NAMES = TOOLS.map((tool) => tool.name)

module.exports = {
  CONTRACT_VERSION: 1,
  TOOLS,
  TOOL_NAMES,
  READ_ONLY_TOOLS,
  CONFIRMATION_TOOLS,
}
