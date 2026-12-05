/**
 * Mock file contents.
 *
 * The prototype has no disk, so previews read from a table keyed by lowercase
 * extension. Content is shaped like the real thing (a CSV is real CSV, a
 * Markdown file is real Markdown) so the preview components do not need
 * special cases for the demo.
 */

export interface MockFileContent {
  kind: 'text' | 'markdown' | 'csv' | 'json' | 'code' | 'image' | 'url' | 'binary'
  text?: string
  /** For `kind: 'image'`: an inline SVG the renderer can draw. */
  imageSvg?: string
  /** For `kind: 'image'` read from disk: a ready-to-use data URL. */
  dataUrl?: string
  language?: string
  size?: number
}

const MARKDOWN_NOTES = `# 配色方案

品牌主色取深蓝，强调色用暖橙，保证在浅色与深色主题下都有足够对比度。

## 主色

- **深蓝** \`#12294A\` — 背景与标题
- **暖橙** \`#E8813A\` — 强调与行动点
- **雾灰** \`#8B94A3\` — 辅助文字

## 使用规则

1. 强调色只用于可点击元素，不用于装饰
2. 正文对比度不低于 4.5:1
3. 深色模式下主色替换为 \`#0E1B2E\`

> 参考：品牌手册 2.3 节，示例见 \`logo.svg\`。

### 待确认

- [ ] 暖橙在深色背景上是否偏亮
- [x] 雾灰用于辅助文字已确认
`

const README_MD = `# 项目A

一个把网页数据落盘、再用文件工具处理的示例项目。

## 目录

| 路径 | 说明 |
| --- | --- |
| \`data/\` | 抓取落盘的数据 |
| \`data/example.com/\` | 按域名分目录，保留原始页面与结构化结果 |

## 用法

\`\`\`bash
weave fetch https://example.com --as csv
\`\`\`

抓取结果会出现在 \`data/<domain>/\` 下，可以直接在文件窗格里打开，也可以让助手继续处理。
`

const PLANS_CSV = `套餐,价格,时长,流量
基础版,29,月付,50GB
标准版,59,月付,200GB
专业版,99,月付,1TB
尊享版,159,月付,2TB
基础版年付,290,年付,600GB
标准版年付,590,年付,2.4TB
专业版年付,990,年付,12TB
尊享版年付,1590,年付,24TB
团队版,299,月付,5TB
团队版年付,2990,年付,60TB
企业版,899,月付,20TB
企业版年付,8990,年付,240TB
`

const REPORT_MD = `# 周报

## 本周完成

1. 打通抓取 → 落盘 → 清洗的链路
2. 修掉分栏拖拽跨过网页时丢失事件的缺陷
3. 补上详情栏预览

## 下周计划

- 接入真实的 Electron 外壳
- 把 iframe 换成 webview
`

const CODE_SAMPLE = `import { createActions } from './core/actions'

// 一条动作表驱动菜单、快捷键、命令面板与助手。
export const actions = createActions(async (id, args) => {
  switch (id) {
    case 'nav.go':
      return { ok: true }
    default:
      return { ok: true }
  }
})
`

function photoSvg(label: string, from: string, to: string): string {
  // A stand-in for a photo: a soft gradient with the file name.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320" viewBox="0 0 480 320">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${from}"/>
      <stop offset="100%" stop-color="${to}"/>
    </linearGradient>
  </defs>
  <rect width="480" height="320" fill="url(#g)"/>
  <circle cx="360" cy="80" r="34" fill="#ffffff" opacity="0.72"/>
  <path d="M0 320 L120 190 L210 250 L300 165 L480 290 L480 320 Z" fill="#000000" opacity="0.25"/>
  <text x="24" y="296" font-family="Segoe UI, sans-serif" font-size="17" fill="#ffffff" opacity="0.92">${label}</text>
</svg>`
}

const BY_NAME: Record<string, MockFileContent> = {
  '配色方案.md': { kind: 'markdown', text: MARKDOWN_NOTES },
  'README.md': { kind: 'markdown', text: README_MD },
  '周报.md': { kind: 'markdown', text: REPORT_MD },
  'plans.csv': { kind: 'csv', text: PLANS_CSV },
  '说明.txt': {
    kind: 'text',
    text:
      '素材目录说明\n\n' +
      '品牌设计：logo 与配色方案，源文件保留在这里。\n' +
      '城市夜景：外拍素材，按拍摄日归档。\n\n' +
      '注意：交付前请确认授权范围。\n',
  },
  '临时.txt': { kind: 'text', text: '这个文件只是随手记的，可以随时删掉。\n' },
  'night-01.jpg': {
    kind: 'image',
    imageSvg: photoSvg('城市夜景 · 01', '#1b2a4a', '#e8813a'),
  },
  'night-02.jpg': {
    kind: 'image',
    imageSvg: photoSvg('城市夜景 · 02', '#2a1b4a', '#3a8ee8'),
  },
  'logo.svg': {
    kind: 'image',
    imageSvg: `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240">
  <rect width="240" height="240" rx="48" fill="#12294A"/>
  <circle cx="120" cy="120" r="62" fill="none" stroke="#E8813A" stroke-width="14"/>
  <circle cx="120" cy="120" r="24" fill="#E8813A"/>
</svg>`,
  },
  'raw.html': {
    kind: 'code',
    language: 'html',
    text:
      '<!doctype html>\n<html lang="en">\n  <head>\n    <title>Example Domain</title>\n' +
      '    <meta charset="utf-8" />\n  </head>\n  <body>\n    <div>\n' +
      '      <h1>Example Domain</h1>\n      <p>This domain is for use in documentation examples.</p>\n' +
      '    </div>\n  </body>\n</html>\n',
  },
  'example.url': {
    kind: 'url',
    text: '[InternetShortcut]\nURL=https://example.com/\n',
  },
  '产品文档.url': {
    kind: 'url',
    text: '[InternetShortcut]\nURL=https://example.com/docs\n',
  },
  '报表.xlsx': { kind: 'binary', size: 88420 },
}

/** Read the mock content for a file name. */
export function readMockFile(name: string): MockFileContent {
  const direct = BY_NAME[name]
  if (direct) return direct

  const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
  switch (ext) {
    case '.md':
      return { kind: 'markdown', text: `# ${name}\n\n（原型没有这个文件的内容）\n` }
    case '.csv':
      return { kind: 'csv', text: '列一,列二\nA,B\n' }
    case '.json':
      return { kind: 'json', text: '{\n  "note": "原型示例"\n}\n' }
    case '.ts':
    case '.js':
    case '.tsx':
      return { kind: 'code', language: 'typescript', text: CODE_SAMPLE }
    case '.txt':
    case '.log':
      return { kind: 'text', text: '（原型没有这个文件的内容）\n' }
    case '.jpg':
    case '.jpeg':
    case '.png':
    case '.webp':
      return { kind: 'image', imageSvg: photoSvg(name, '#20304a', '#4c8dff') }
    case '.url':
    case '.webloc':
      return { kind: 'url', text: '[InternetShortcut]\nURL=https://example.com/\n' }
    default:
      return { kind: 'binary' }
  }
}

/** Extract the URL from a .url / .webloc content blob. */
export function urlFromShortcut(text: string): string | undefined {
  const match = /URL=(.+)/i.exec(text)
  return match?.[1]?.trim()
}
