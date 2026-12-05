// Generate the DSH bundle that registers the Weave MCP spike server.
//
// Produces a configuration-only bundle: a manifest with dsh.bundle.patch, the
// patch that inserts @deepseek-ai/dsh-mcp-client with stdio transport, locale
// resources, and an icon.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const bundleDir = path.join(here, 'bundle')

const NODE_EXE =
  process.env.WEAVE_NODE_EXE ??
  'C:\\Users\\oleen\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe'
const SERVER = path.join(here, 'server.mjs')

fs.rmSync(bundleDir, { recursive: true, force: true })
fs.mkdirSync(path.join(bundleDir, 'locale'), { recursive: true })
fs.mkdirSync(path.join(bundleDir, 'docs'), { recursive: true })

// --- manifest ---------------------------------------------------------
fs.writeFileSync(
  path.join(bundleDir, 'package.json'),
  JSON.stringify(
    {
      name: '@local/weave-spike-mcp',
      version: '0.1.0',
      private: true,
      type: 'module',
      exports: { './locale/*.json': './locale/*.json', './icon': './icon.svg' },
      files: ['cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg'],
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    },
    null,
    2,
  ) + '\n',
)

// --- patch: register the MCP client row --------------------------------
const yaml = `- insert:
    - id: weave-spike-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: weave
        transport: stdio
        command: ${JSON.stringify(NODE_EXE)}
        args:
          - ${JSON.stringify(SERVER)}
        failOnStartupError: true
`
fs.writeFileSync(path.join(bundleDir, 'cordis.patch.yml'), yaml)

// --- locales ----------------------------------------------------------
const TITLES = {
  en: {
    title: 'Weave local tools (spike)',
    description:
      'Connects Weave to the agent over a local stdio MCP server, exposing ping, directory listing and file reading.',
  },
  de: {
    title: 'Weave-Werkzeuge (Spike)',
    description:
      'Verbindet Weave über einen lokalen stdio-MCP-Server mit dem Agenten und stellt Ping, Verzeichnisliste und Dateilesen bereit.',
  },
  es: {
    title: 'Herramientas de Weave (prueba)',
    description:
      'Conecta Weave con el agente mediante un servidor MCP stdio local y expone ping, listado de directorios y lectura de archivos.',
  },
  fr: {
    title: 'Outils Weave (prototype)',
    description:
      "Connecte Weave à l'agent via un serveur MCP stdio local et expose ping, le listage de répertoires et la lecture de fichiers.",
  },
  ja: {
    title: 'Weave ローカルツール（検証）',
    description:
      'ローカル stdio MCP サーバー経由で Weave をエージェントに接続し、ping・ディレクトリ一覧・ファイル読み取りを提供します。',
  },
  pt: {
    title: 'Ferramentas do Weave (teste)',
    description:
      'Conecta o Weave ao agente por um servidor MCP stdio local, expondo ping, listagem de diretórios e leitura de arquivos.',
  },
  ru: {
    title: 'Локальные инструменты Weave (проверка)',
    description:
      'Подключает Weave к агенту через локальный MCP-сервер stdio: ping, список каталога и чтение файлов.',
  },
  zh: {
    title: 'Weave 本地工具（验证）',
    description: '通过本地 stdio MCP 服务器把 Weave 接到智能体，提供 ping、目录列表与文件读取。',
  },
}

for (const [lang, meta] of Object.entries(TITLES)) {
  fs.writeFileSync(
    path.join(bundleDir, 'locale', `${lang}.json`),
    JSON.stringify({ meta: { ...meta, detail: 'docs/DETAIL.md' } }, null, 2) + '\n',
  )
}

// --- detail doc -------------------------------------------------------
fs.writeFileSync(
  path.join(bundleDir, 'docs', 'DETAIL.md'),
  `# Weave 本地工具（P0.3 验证）

这是一个**只做连通性验证**的配置型 bundle：它把 \`@deepseek-ai/dsh-mcp-client\` 接上一个本地
stdio MCP 服务器（\`weave/tools/spike-mcp/server.mjs\`），用来证明 DSH 能连接 Weave 提供的 MCP 服务。

## 暴露的工具

| 工具 | 作用 |
|---|---|
| \`weave_ping\` | 健康检查，返回 PID 与工作目录 |
| \`weave_list_dir\` | 列出一个真实目录 |
| \`weave_read_file\` | 读取一个真实文本文件 |
| \`weave_get_context\` | 返回 Weave 界面上下文（原型占位） |

## 这不是产品形态

真实产品里这些工具会由 Weave 主进程提供，覆盖文件域、浏览器域与动作表。这里只验证链路。
`,
)

// --- icon -------------------------------------------------------------
fs.writeFileSync(
  path.join(bundleDir, 'icon.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36">
  <rect x="6" y="10" width="10" height="16" rx="2.5" fill="#12294A"/>
  <rect x="20" y="10" width="10" height="16" rx="2.5" fill="#12294A"/>
  <path d="M11 18h14" fill="none" stroke="#E8813A" stroke-width="2.2" stroke-linecap="round"/>
  <circle cx="18" cy="18" r="2.6" fill="#E8813A"/>
</svg>
`,
)

console.log(`bundle written to ${bundleDir}`)
for (const entry of fs.readdirSync(bundleDir)) console.log(`  ${entry}`)
