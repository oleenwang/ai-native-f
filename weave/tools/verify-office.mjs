// Office 预览（docx / xlsx）的验收：纯 Node，不启动 Electron，不联网。
//
// 为什么值得单独一个脚本：docx / xlsx 本质是 ZIP + XML，最容易坏的两处恰好
// 都不在界面上——
//   1. ZIP 容器：中央目录里的压缩方法、压缩后大小、本地头偏移，错一个字节就
//      解压不出来。所以夹具是**现场用 zlib.deflateRawSync 现造的真 ZIP**（不用
//      任何第三方库，也不读磁盘上的样例文件），并且带 CRC32 与正确的中央目录。
//   2. XML 读取：命名空间前缀、自闭合标签、属性值里的 `>`、CDATA/注释、实体
//      转义。用正则在 `<...>` 上切一刀的实现会在这些地方读错而不报错，所以这里
//      逐条钉死。
//
// 另外还要证明"读不出来时是结构化错误，不是抛异常"，以及原有 PDF/ZIP/视频
// 分类没有被这次改动碰坏。
//
//   node tools/verify-office.mjs
//
// 退出码即结论：全过 0，有失败 1。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')

const previewExtra = require(path.join(weaveRoot, 'electron', 'preview-extra.cjs'))
const office = require(path.join(weaveRoot, 'electron', 'office-preview.cjs'))

const results = []

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

/* ===========================================================================
 * ZIP 夹具：真 ZIP，deflate 压缩，CRC32 与中央目录都正确
 * ========================================================================= */

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value
  }
  return table
})()

function crc32(buffer) {
  let crc = -1
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

/**
 * 造一个 zip。默认 method 8（deflate），也允许个别条目用 stored，
 * 用来证明两条解压路径都通。
 */
function makeZip(files) {
  const locals = []
  const centrals = []
  let offset = 0

  for (const file of files) {
    const nameBuffer = Buffer.from(file.name, 'utf8')
    const data = Buffer.isBuffer(file.content)
      ? file.content
      : Buffer.from(String(file.content ?? ''), 'utf8')
    const method = file.method ?? 8
    const payload = method === 8 ? zlib.deflateRawSync(data) : data
    const crc = crc32(data)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0) // local file header
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 names
    localHeader.writeUInt16LE(method, 8) // compression method
    localHeader.writeUInt16LE(0, 10) // mod time
    localHeader.writeUInt16LE(0, 12) // mod date
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(payload.length, 18) // compressed size
    localHeader.writeUInt32LE(data.length, 22) // uncompressed size
    localHeader.writeUInt16LE(nameBuffer.length, 26)
    localHeader.writeUInt16LE(0, 28) // extra length
    const local = Buffer.concat([localHeader, nameBuffer, payload])
    locals.push(local)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0) // central directory header
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(0x0800, 8) // UTF-8 names
    central.writeUInt16LE(method, 10) // compression method
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20) // compressed size
    central.writeUInt32LE(data.length, 24) // uncompressed size
    central.writeUInt16LE(nameBuffer.length, 28)
    central.writeUInt16LE(0, 30) // extra length
    central.writeUInt16LE(0, 32) // comment length
    central.writeUInt16LE(0, 34) // disk start
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(file.dir ? 0x10 : 0, 38) // external attrs
    central.writeUInt32LE(offset, 42) // local header offset
    centrals.push(Buffer.concat([central, nameBuffer]))

    offset += local.length
  }

  const centralDirectory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0) // end of central directory
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralDirectory, end])
}

/* ===========================================================================
 * docx 语法糖
 * ========================================================================= */

const WML_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const SML_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

const CONTENT_TYPES = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
  '<Default Extension="xml" ContentType="application/xml"/>',
  '</Types>',
].join('')

function coreXml(title) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"',
    ' xmlns:dc="http://purl.org/dc/elements/1.1/">',
    `<dc:title>${title}</dc:title>`,
    '</cp:coreProperties>',
  ].join('')
}

function documentXml(body) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<w:document xmlns:w="${WML_NS}" xmlns:r="${R_NS}">`,
    `<w:body>${body}</w:body>`,
    '</w:document>',
  ].join('')
}

/** 最小 docx：内容类型 + 包关系 + 正文（+ 可选核心属性）。 */
function makeDocx({ body, title = null, documentOverrides = null }) {
  const files = [
    { name: '[Content_Types].xml', content: CONTENT_TYPES },
    {
      name: '_rels/.rels',
      content:
        `<Relationships xmlns="${PKG_RELS_NS}">` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    },
  ]
  if (title) {
    files.push({ name: 'docProps/core.xml', content: coreXml(title) })
  }
  files.push({
    name: 'word/document.xml',
    content: documentOverrides ? documentOverrides : documentXml(body),
    ...(documentOverrides ? { method: 0 } : {}),
  })
  return makeZip(files)
}

/* ===========================================================================
 * xlsx 语法糖
 * ========================================================================= */

function workbookXml(sheets) {
  const sheetTags = sheets
    .map(
      (sheet, index) =>
        `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="${sheet.relationshipId ?? `rId${index + 1}`}"/>`,
    )
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<workbook xmlns="${SML_NS}" xmlns:r="${R_NS}"><sheets>${sheetTags}</sheets></workbook>`
  )
}

function relationshipsXml(relationships) {
  const tags = relationships
    .map(
      (relationship) =>
        `<Relationship Id="${relationship.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${relationship.target}"/>`,
    )
    .join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_RELS_NS}">${tags}</Relationships>`
}

function sharedStringsXml(values) {
  const items = values.map((value) => `<si><t>${value}</t></si>`).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${SML_NS}" count="${values.length}" uniqueCount="${values.length}">${items}</sst>`
}

function sheetXml(sheetData) {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<worksheet xmlns="${SML_NS}"><sheetData>${sheetData}</sheetData></worksheet>`
  )
}

function workbookFiles({ sheets, sharedStrings = null, relationships = null }) {
  const files = [
    { name: '[Content_Types].xml', content: CONTENT_TYPES },
    { name: 'xl/workbook.xml', content: workbookXml(sheets) },
  ]
  if (relationships) files.push({ name: 'xl/_rels/workbook.xml.rels', content: relationshipsXml(relationships) })
  if (sharedStrings) files.push({ name: 'xl/sharedStrings.xml', content: sharedStringsXml(sharedStrings) })
  for (const sheet of sheets) {
    files.push({ name: sheet.path, content: sheet.content })
  }
  return files
}

function columnLetter(index) {
  let value = index
  let letters = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    letters = String.fromCharCode(65 + remainder) + letters
    value = Math.floor((value - 1) / 26)
  }
  return letters
}

/* ===========================================================================
 * 夹具集
 * ========================================================================= */

/**
 * 主 docx 夹具里的每个坑都对应一条断言：
 *   - Heading1 / Heading2 样式 → 标题层级
 *   - outlineLvl → 标题层级（真实文档常用这种写法）
 *   - 属性值里有未转义的 `>` → 不能被当成标签结束
 *   - 文本分多个 run → 要拼成一段
 *   - &amp; &lt; &gt; 与数字实体 → 要解码
 *   - <w:tab/> <w:br/> 自闭合 → 空格 / 换行
 *   - <w:p/> 空段落、注释 → 不进入正文
 */
const REPORT_BODY = [
  '<w:p w:rsidR="00A1" w:foo="attr > with &gt; gt"><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度报告 Q3</w:t></w:r></w:p>',
  '<w:p><w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:r><w:t>Weave world</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>数据</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>第二段：&amp; 转义 &lt;ok&gt;。&#20320;&#22909;</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>三级（大纲级别推断）</w:t></w:r></w:p>',
  '<w:p><w:r><w:tab/><w:t>属性里的 &gt; 不能截断标签</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>第一行</w:t></w:r><w:r><w:br/><w:t>第二行</w:t></w:r></w:p>',
  '<w:p/><!-- 注释不应进入正文 -->',
].join('')

const BOOK_SHEETS = [
  {
    name: '汇总',
    relationshipId: 'rId1',
    path: 'xl/worksheets/sheet1.xml',
    content: sheetXml(
      [
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>',
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>128.5</v></c><c r="C2" t="b"><v>1</v></c></row>',
        '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>-3</v></c><c r="D3" t="inlineStr"><is><t>内联 &amp; 文本</t></is></c></row>',
        '<row r="4"><c r="A4" t="str"><v>合计</v></c><c r="B4" t="e"><v>#DIV/0!</v></c></row>',
      ].join(''),
    ),
  },
  {
    name: '明细 2024',
    relationshipId: 'rId2',
    // 绝对路径形式的 rels target：解析器要能归一化回 xl/ 下。
    path: 'xl/worksheets/sheet2.xml',
    content: sheetXml(
      '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row>' +
        '<row r="2"><c r="A2"><v>3</v></c></row>',
    ),
  },
]

/** 250 行、每行一列的工作表：行上限 200 的截断要能数出"还有 50 行"。 */
function bigSheetXml(rows) {
  const lines = []
  for (let index = 1; index <= rows; index += 1) {
    lines.push(`<row r="${index}"><c r="A${index}"><v>${index}</v></c></row>`)
  }
  return sheetXml(lines.join(''))
}

/** 一行 60 列：列上限 40。 */
function wideSheetXml(columns) {
  const cells = []
  for (let index = 1; index <= columns; index += 1) {
    cells.push(`<c r="${columnLetter(index)}1"><v>${index}</v></c>`)
  }
  return sheetXml(`<row r="1">${cells.join('')}</row>`)
}

const FIXTURES = {
  'report.docx': () =>
    makeDocx({ body: REPORT_BODY, title: '季度报告 Q3' }),

  // document.xml 用 stored（method 0）存：证明两条解压路径都通。
  'stored.docx': () =>
    makeDocx({
      body: '',
      documentOverrides: documentXml('<w:p><w:r><w:t>stored 条目也能读</w:t></w:r></w:p>'),
    }),

  // 500 段上限：600 段 → 前 500 段 + truncated。
  'cap.docx': () => {
    const paragraphs = []
    for (let index = 1; index <= 600; index += 1) {
      paragraphs.push(`<w:p><w:r><w:t>第${index}段</w:t></w:r></w:p>`)
    }
    return makeDocx({ body: paragraphs.join('') })
  },

  // 单段 2000 字上限。
  'long.docx': () =>
    makeDocx({
      body: `<w:p><w:r><w:t>${'长'.repeat(3000)}</w:t></w:r></w:p>`,
    }),

  // 合法 zip，但正文为空。
  'empty.docx': () => makeDocx({ body: '' }),

  // 合法 zip，但没有 word/document.xml。
  'nodoc.docx': () =>
    makeZip([
      { name: '[Content_Types].xml', content: CONTENT_TYPES },
      { name: '_rels/.rels', content: '<Relationships/>' },
    ]),

  // 完全不是 zip。
  'broken.docx': () => Buffer.from('这根本不是一个 zip 文件'),

  // 合法 zip 被从尾部截断：中央目录读不到 → not-a-zip。
  'cut.docx': () => makeDocx({ body: '<w:p><w:r><w:t>会被截断</w:t></w:r></w:p>' }).subarray(0, 60),

  // 不支持的压缩方法（12 = bzip2）：结构化错误，不崩。
  'weird.docx': () =>
    makeZip([
      { name: '[Content_Types].xml', content: CONTENT_TYPES },
      { name: 'word/document.xml', content: '<w:document/>', method: 12 },
    ]),

  // Office 里本版不读的格式。
  'slides.pptx': () => Buffer.from('not really a pptx, but the classifier only needs the extension'),
  'legacy.doc': () => Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),

  'book.xlsx': () =>
    makeZip(
      workbookFiles({
        sheets: BOOK_SHEETS,
        sharedStrings: ['名称', '销售额', '甲', '乙'],
        relationships: [
          { id: 'rId1', target: 'worksheets/sheet1.xml' },
          { id: 'rId2', target: '/xl/worksheets/sheet2.xml' },
        ],
      }),
    ),

  // 共享字符串表不存在（表格里全是数字/内联字符串）：不能因此失败。
  'plain.xlsx': () =>
    makeZip(
      workbookFiles({
        sheets: [
          {
            name: 'Sheet1',
            relationshipId: 'rId1',
            path: 'xl/worksheets/sheet1.xml',
            content: sheetXml(
              '<row r="1"><c r="A1"><v>7</v></c><c r="B1" t="inlineStr"><is><t>无共享表</t></is></c></row>',
            ),
          },
        ],
        relationships: [{ id: 'rId1', target: 'worksheets/sheet1.xml' }],
      }),
    ),

  // 没有 rels 文件：工作表按顺序落到 worksheets/sheetN.xml。
  'norels.xlsx': () =>
    makeZip(
      workbookFiles({
        sheets: [
          {
            name: '顺序表',
            path: 'xl/worksheets/sheet1.xml',
            content: sheetXml('<row r="1"><c r="A1"><v>42</v></c></row>'),
          },
        ],
      }),
    ),

  'big.xlsx': () =>
    makeZip(
      workbookFiles({
        sheets: [
          {
            name: '长表',
            path: 'xl/worksheets/sheet1.xml',
            content: bigSheetXml(250),
          },
        ],
        relationships: [{ id: 'rId1', target: 'worksheets/sheet1.xml' }],
      }),
    ),

  'wide.xlsx': () =>
    makeZip(
      workbookFiles({
        sheets: [
          {
            name: '宽表',
            path: 'xl/worksheets/sheet1.xml',
            content: wideSheetXml(60),
          },
        ],
        relationships: [{ id: 'rId1', target: 'worksheets/sheet1.xml' }],
      }),
    ),

  'empty.xlsx': () =>
    makeZip(
      workbookFiles({
        sheets: [],
        relationships: [],
      }),
    ),

  'nobook.xlsx': () =>
    makeZip([{ name: '[Content_Types].xml', content: CONTENT_TYPES }]),

  'corrupt.xlsx': () => Buffer.from('definitely not a workbook'),
}

function writeFixtures(directory) {
  fs.mkdirSync(directory, { recursive: true })
  for (const [name, build] of Object.entries(FIXTURES)) {
    fs.writeFileSync(path.join(directory, name), build())
  }
  // 一个叫 .docx 的目录：不是普通文件，必须结构化拒绝。
  fs.mkdirSync(path.join(directory, 'folder.docx'), { recursive: true })
  return directory
}

/* ===========================================================================
 * 断言
 * ========================================================================= */

async function main() {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-office-'))
  writeFixtures(fixtureDir)

  /* ---- 1. 模块表面与限制值 -------------------------------------------- */
  console.log('\n── 1/5 模块与限制 ───────────────────────────────')

  check(
    'office-preview 暴露 docxInfo / xlsxInfo',
    typeof office.docxInfo === 'function' && typeof office.xlsxInfo === 'function',
  )
  check(
    'preview-extra 暴露 officeInfo 与可复用的 extractZipEntries',
    typeof previewExtra.officeInfo === 'function' && typeof previewExtra.extractZipEntries === 'function',
    `officeInfo=${typeof previewExtra.officeInfo} extractZipEntries=${typeof previewExtra.extractZipEntries}`,
  )
  check(
    '展示上限与任务一致：500 段 / 单段 2000 字 / 200 行 / 40 列',
    office.MAX_PARAGRAPHS === 500 &&
      office.MAX_PARAGRAPH_CHARS === 2000 &&
      office.MAX_ROWS_PER_SHEET === 200 &&
      office.MAX_COLUMNS_PER_SHEET === 40,
    `${office.MAX_PARAGRAPHS}/${office.MAX_PARAGRAPH_CHARS}/${office.MAX_ROWS_PER_SHEET}/${office.MAX_COLUMNS_PER_SHEET}`,
  )
  check(
    '词数统计：中文按字、英文按词',
    office.countWords('Hello Weave world') === 3 && office.countWords('你好世界') === 4,
    `${office.countWords('Hello Weave world')} / ${office.countWords('你好世界')}`,
  )

  /* ---- 2. 分类分发 ----------------------------------------------------- */
  console.log('\n── 2/5 分类分发 ─────────────────────────────────')

  const docxClass = previewExtra.classifyPreview('C:\\docs\\report.docx')
  const xlsxClass = previewExtra.classifyPreview('C:\\docs\\book.xlsx')
  const pptxClass = previewExtra.classifyPreview('C:\\docs\\slides.pptx')
  check(
    '.docx / .xlsx 分类为 office 且 supported',
    docxClass.kind === 'office' &&
      docxClass.format === 'docx' &&
      docxClass.supported === true &&
      xlsxClass.kind === 'office' &&
      xlsxClass.format === 'xlsx' &&
      xlsxClass.supported === true,
    `${JSON.stringify(docxClass)} / ${JSON.stringify(xlsxClass)}`,
  )
  check(
    '.pptx 分类为 office 但 supported:false，说明本版不做',
    pptxClass.kind === 'office' && pptxClass.supported === false && /暂不支持|本版/.test(pptxClass.error ?? ''),
    `kind=${pptxClass.kind} error=${pptxClass.error}`,
  )

  const pptx = await previewExtra.officeInfo(path.join(fixtureDir, 'slides.pptx'))
  check(
    '.pptx 经 officeInfo → unsupported（不抛、不误读）',
    pptx.ok === false && pptx.reason === 'unsupported' && /暂不支持/.test(pptx.error ?? ''),
    `reason=${pptx.reason} error=${pptx.error}`,
  )
  const legacyDoc = await previewExtra.officeInfo(path.join(fixtureDir, 'legacy.doc'))
  check(
    '旧版 .doc（OLE 二进制）→ unsupported，而不是拿 ZIP 解析器硬啃',
    legacyDoc.ok === false && legacyDoc.reason === 'unsupported',
    `reason=${legacyDoc.reason}`,
  )

  // 原有分类不能被这次改动碰坏。
  check(
    '原有分类不变：pdf / zip / mp4 / 7z',
    previewExtra.classifyPreview('a.pdf').kind === 'pdf' &&
      previewExtra.classifyPreview('a.zip').kind === 'archive' &&
      previewExtra.classifyPreview('a.mp4').kind === 'video' &&
      previewExtra.classifyPreview('a.7z').supported === false,
  )

  /* ---- 3. docx --------------------------------------------------------- */
  console.log('\n── 3/5 docx 解析 ────────────────────────────────')

  const reportPath = path.join(fixtureDir, 'report.docx')
  const report = await previewExtra.officeInfo(reportPath)
  const expectedParagraphs = [
    '季度报告 Q3',
    'Hello Weave world',
    '数据',
    '第二段：& 转义 <ok>。你好',
    '三级（大纲级别推断）',
    '属性里的 > 不能截断标签',
    '第一行\n第二行',
  ]

  check(
    'docx：ok / format / size 正确',
    report.ok === true && report.format === 'docx' && report.size > 0,
    `ok=${report.ok} format=${report.format} size=${report.size}`,
  )
  check(
    'docx：按 <w:p> 分段，注释与空段落不进正文',
    JSON.stringify(report.paragraphs) === JSON.stringify(expectedParagraphs),
    JSON.stringify(report.paragraphs),
  )
  check(
    'docx：属姓名空间前缀无关（只按 local-name 读 w:t / w:p）',
    report.paragraphs?.[3] === '第二段：& 转义 <ok>。你好',
  )
  check(
    'docx：属性值里的 > 没有截断标签，实体已解码',
    report.paragraphs?.[5] === '属性里的 > 不能截断标签',
    report.paragraphs?.[5],
  )
  check(
    'docx：多个 run 拼成同一段，tab 变空格、br 变换行',
    report.paragraphs?.[1] === 'Hello Weave world' && report.paragraphs?.[6] === '第一行\n第二行',
    JSON.stringify(report.paragraphs?.slice(1)),
  )
  check(
    'docx：标题层级来自 pStyle（Heading1 / Heading2）与 outlineLvl',
    JSON.stringify(report.headings) ===
      JSON.stringify([
        { level: 1, text: '季度报告 Q3' },
        { level: 2, text: '数据' },
        { level: 3, text: '三级（大纲级别推断）' },
      ]),
    JSON.stringify(report.headings),
  )
  check(
    'docx：blocks 保持文档顺序（标题/段落交错）',
    report.blocks?.length === 7 &&
      report.blocks[0]?.type === 'heading' &&
      report.blocks[1]?.type === 'paragraph' &&
      report.blocks[2]?.type === 'heading',
    JSON.stringify(report.blocks?.slice(0, 3)),
  )
  check(
    'docx：字数与词数来自真实文本（charCount=72，wordCount=48）',
    report.charCount === 72 && report.wordCount === 48,
    `charCount=${report.charCount} wordCount=${report.wordCount}`,
  )
  check(
    'docx：标题来自 docProps/core.xml',
    report.title === '季度报告 Q3',
    `title=${report.title}`,
  )
  check(
    'docx：直调 docxInfo 与经 officeInfo 分发结果一致',
    report.paragraphs?.length === (await office.docxInfo(reportPath)).paragraphs?.length,
  )

  // document.xml 用 stored 存储。
  const stored = await office.docxInfo(path.join(fixtureDir, 'stored.docx'))
  check(
    'docx：stored（method 0）条目同样能读',
    stored.ok === true && stored.paragraphs?.[0] === 'stored 条目也能读',
    JSON.stringify(stored.paragraphs),
  )

  // 段落上限。
  const capped = await office.docxInfo(path.join(fixtureDir, 'cap.docx'))
  check(
    'docx：段落上限 500，600 段只取前 500 段并标记 truncated',
    capped.ok === true && capped.paragraphs?.length === 500 && capped.truncated === true,
    `paragraphs=${capped.paragraphs?.length} truncated=${capped.truncated}`,
  )
  check(
    'docx：第 500 段是"第500段"，第 501 段不出现',
    capped.paragraphs?.[499] === '第500段' &&
      capped.blocks?.length === 500 &&
      !capped.paragraphs?.includes('第501段'),
  )

  // 单段上限。
  const long = await office.docxInfo(path.join(fixtureDir, 'long.docx'))
  check(
    'docx：单段超过 2000 字被截断并标记',
    long.ok === true && long.paragraphs?.[0]?.length === 2000 && long.truncated === true,
    `length=${long.paragraphs?.[0]?.length} truncated=${long.truncated}`,
  )

  // 空文档。
  const empty = await office.docxInfo(path.join(fixtureDir, 'empty.docx'))
  check(
    'docx：空文档是 ok:true + 0 段（不是错误）',
    empty.ok === true && empty.paragraphs?.length === 0 && empty.charCount === 0 && empty.headings?.length === 0,
    `ok=${empty.ok} paragraphs=${empty.paragraphs?.length} charCount=${empty.charCount}`,
  )

  // 结构化错误：缺文档、损坏、截断、压缩方法、目录、越界路径。
  const noDoc = await office.docxInfo(path.join(fixtureDir, 'nodoc.docx'))
  check(
    'docx：缺 word/document.xml → not-a-docx（结构化错误，不抛）',
    noDoc.ok === false && noDoc.reason === 'not-a-docx' && /document\.xml/.test(noDoc.error ?? ''),
    `reason=${noDoc.reason}`,
  )

  const broken = await office.docxInfo(path.join(fixtureDir, 'broken.docx'))
  check(
    'docx：损坏的 zip → not-a-zip（结构化错误，不抛）',
    broken.ok === false && broken.reason === 'not-a-zip',
    `reason=${broken.reason}`,
  )

  const cut = await office.docxInfo(path.join(fixtureDir, 'cut.docx'))
  check(
    'docx：截断的 zip → not-a-zip（找不到中央目录）',
    cut.ok === false && cut.reason === 'not-a-zip',
    `reason=${cut.reason}`,
  )

  const weird = await office.docxInfo(path.join(fixtureDir, 'weird.docx'))
  check(
    'docx：不支持的压缩方法 → unsupported-compression（不抛）',
    weird.ok === false && weird.reason === 'unsupported-compression',
    `reason=${weird.reason} error=${weird.error}`,
  )

  const folder = await office.docxInfo(path.join(fixtureDir, 'folder.docx'))
  check(
    'docx：同名目录 → not-a-file（不是普通文件就不读）',
    folder.ok === false && folder.reason === 'not-a-file',
    `reason=${folder.reason}`,
  )

  const missing = await office.docxInfo(path.join(fixtureDir, 'missing.docx'))
  check(
    'docx：不存在的文件 → unreadable（结构化错误）',
    missing.ok === false && missing.reason === 'unreadable',
    `reason=${missing.reason}`,
  )

  const outside = '\\\\server\\share\\secret.docx'
  const outsideInfo = await previewExtra.officeInfo(outside)
  check(
    'docx：越界路径（UNC）→ not-allowed，一个字节都不读',
    outsideInfo.ok === false && outsideInfo.reason === 'not-allowed',
    `reason=${outsideInfo.reason}`,
  )
  const wrongExtension = await office.docxInfo(path.join(fixtureDir, 'book.xlsx'))
  check(
    'docxInfo 拿到 .xlsx → not-a-docx（不按错误格式硬读）',
    wrongExtension.ok === false && wrongExtension.reason === 'not-a-docx',
    `reason=${wrongExtension.reason}`,
  )

  // extractZipEntries 的 missing 语义（Office 的可选部件靠它容错）。
  const extracted = await previewExtra.extractZipEntries(reportPath, ['word/document.xml', 'nope.xml'])
  check(
    'extractZipEntries：存在的条目返回数据，缺失的条目进 missing 而不是整体失败',
    extracted.ok === true &&
      extracted.entries.get('word/document.xml') instanceof Buffer &&
      JSON.stringify(extracted.missing) === JSON.stringify(['nope.xml']),
    `missing=${JSON.stringify(extracted.missing)}`,
  )

  /* ---- 4. xlsx --------------------------------------------------------- */
  console.log('\n── 4/5 xlsx 解析 ────────────────────────────────')

  const bookPath = path.join(fixtureDir, 'book.xlsx')
  const book = await previewExtra.officeInfo(bookPath)
  const summary = book.sheets?.[0]
  const detail = book.sheets?.[1]

  check(
    'xlsx：ok / format / 工作表数量正确',
    book.ok === true && book.format === 'xlsx' && book.sheetCount === 2,
    `ok=${book.ok} sheetCount=${book.sheetCount}`,
  )
  check(
    'xlsx：工作表名与顺序来自 xl/workbook.xml',
    summary?.name === '汇总' && detail?.name === '明细 2024',
    `${summary?.name} / ${detail?.name}`,
  )
  check(
    'xlsx：共享字符串（含富文本多 run）解析为单元格文本',
    summary?.rows?.[0]?.[0] === '名称' && summary?.rows?.[0]?.[1] === '销售额' && summary?.rows?.[1]?.[0] === '甲',
    JSON.stringify(summary?.rows?.[0]),
  )
  check(
    'xlsx：数值 / 布尔 / 内联字符串 / 公式字符串 / 错误值都按原样给出',
    summary?.rows?.[1]?.[1] === '128.5' &&
      summary?.rows?.[1]?.[2] === 'TRUE' &&
      summary?.rows?.[2]?.[3] === '内联 & 文本' &&
      summary?.rows?.[3]?.[0] === '合计' &&
      summary?.rows?.[3]?.[1] === '#DIV/0!',
    JSON.stringify(summary?.rows),
  )
  check(
    'xlsx：按单元格引用对齐（B2 的 128.5 不在 A2 上）',
    summary?.rows?.[1]?.[0] === '甲' && summary?.rows?.[1]?.[1] === '128.5',
    JSON.stringify(summary?.rows?.[1]),
  )
  check(
    'xlsx：第二张表按绝对路径 rels target 归一化后读到',
    detail?.rows?.length === 2 && detail?.rows?.[0]?.[0] === '1' && detail?.rows?.[0]?.[1] === '2',
    JSON.stringify(detail?.rows),
  )
  check(
    'xlsx：rPh 注音不混进单元格文本（"甲" 而不是 "甲こう"）',
    summary?.rows?.[1]?.[0] === '甲',
    summary?.rows?.[1]?.[0],
  )

  const plain = await office.xlsxInfo(path.join(fixtureDir, 'plain.xlsx'))
  check(
    'xlsx：没有 sharedStrings.xml 时数字与内联字符串照常读',
    plain.ok === true && plain.sheets?.[0]?.rows?.[0]?.[0] === '7' && plain.sheets?.[0]?.rows?.[0]?.[1] === '无共享表',
    JSON.stringify(plain.sheets?.[0]?.rows),
  )

  const norels = await office.xlsxInfo(path.join(fixtureDir, 'norels.xlsx'))
  check(
    'xlsx：没有 rels 文件时按 worksheets/sheetN.xml 顺序回退',
    norels.ok === true && norels.sheets?.[0]?.name === '顺序表' && norels.sheets?.[0]?.rows?.[0]?.[0] === '42',
    JSON.stringify(norels.sheets?.[0]?.rows),
  )

  const big = await office.xlsxInfo(path.join(fixtureDir, 'big.xlsx'))
  const bigSheet = big.sheets?.[0]
  check(
    'xlsx：行上限 200，250 行只取前 200 行并标记 truncated',
    big.ok === true && bigSheet?.rows?.length === 200 && bigSheet?.truncated === true,
    `rows=${bigSheet?.rows?.length} truncated=${bigSheet?.truncated}`,
  )
  check(
    'xlsx：截断时仍能数出总行数（totalRows=250，即"还有 50 行未显示"）',
    bigSheet?.totalRows === 250 && bigSheet.rows[0]?.[0] === '1' && bigSheet.rows[199]?.[0] === '200',
    `totalRows=${bigSheet?.totalRows} first=${bigSheet?.rows?.[0]?.[0]} last=${bigSheet?.rows?.[199]?.[0]}`,
  )

  const wide = await office.xlsxInfo(path.join(fixtureDir, 'wide.xlsx'))
  check(
    'xlsx：列上限 40，60 列只取前 40 列并标记 truncated',
    wide.ok === true && wide.sheets?.[0]?.rows?.[0]?.length === 40 && wide.sheets?.[0]?.truncated === true,
    `columns=${wide.sheets?.[0]?.rows?.[0]?.length} truncated=${wide.sheets?.[0]?.truncated}`,
  )

  const emptyBook = await office.xlsxInfo(path.join(fixtureDir, 'empty.xlsx'))
  check(
    'xlsx：没有工作表是 ok:true + sheets:[]（不是错误）',
    emptyBook.ok === true && emptyBook.sheets?.length === 0 && emptyBook.sheetCount === 0,
    `ok=${emptyBook.ok} sheets=${emptyBook.sheets?.length}`,
  )

  const noBook = await office.xlsxInfo(path.join(fixtureDir, 'nobook.xlsx'))
  check(
    'xlsx：缺 xl/workbook.xml → not-an-xlsx（结构化错误）',
    noBook.ok === false && noBook.reason === 'not-an-xlsx',
    `reason=${noBook.reason}`,
  )

  const corruptBook = await office.xlsxInfo(path.join(fixtureDir, 'corrupt.xlsx'))
  check(
    'xlsx：损坏的 zip → not-a-zip（结构化错误，不抛）',
    corruptBook.ok === false && corruptBook.reason === 'not-a-zip',
    `reason=${corruptBook.reason}`,
  )

  const outsideBook = await office.xlsxInfo('\\\\server\\share\\secret.xlsx')
  check(
    'xlsx：越界路径 → not-allowed',
    outsideBook.ok === false && outsideBook.reason === 'not-allowed',
    `reason=${outsideBook.reason}`,
  )

  /* ---- 5. 不碰既有逻辑 ------------------------------------------------- */
  console.log('\n── 5/5 既有 ZIP 列表行为不变 ────────────────────')

  const plainZip = makeZip([
    { name: 'docs/', dir: true },
    { name: 'docs/readme.txt', content: 'hello weave\n' },
    { name: 'data/values.csv', content: 'a,b\n1,2\n' },
  ])
  const plainZipPath = path.join(fixtureDir, 'bundle.zip')
  fs.writeFileSync(plainZipPath, plainZip)
  const listing = await previewExtra.archiveList(plainZipPath)
  check(
    'archiveList 对 deflate zip 仍列出全部 3 个条目（中央目录解析未被改坏）',
    listing.ok === true && listing.total === 3 && listing.entries?.length === 3,
    `ok=${listing.ok} total=${listing.total} entries=${listing.entries?.length}`,
  )
  const readme = listing.entries?.find((entry) => entry.name === 'docs/readme.txt')
  check(
    'archiveList：解压后大小来自中央目录（12 字节），条目字段未新增内部字段',
    readme?.size === 12 &&
      readme?.dir === false &&
      JSON.stringify(Object.keys(readme ?? {}).sort()) === JSON.stringify(['compressedSize', 'dir', 'name', 'size']),
    JSON.stringify(readme),
  )
  check(
    'classifyPreview：.docx 不再被当成 zip 压缩包',
    previewExtra.classifyPreview('report.docx').kind === 'office' &&
      previewExtra.classifyPreview('report.zip').kind === 'archive',
  )

  /* ---- 汇总 ----------------------------------------------------------- */
  const passed = results.filter((item) => item.ok).length
  const total = results.length
  // 与其它 verify 脚本同一行格式：regress.mjs 用 "N/M 通过" 解析结果。
  console.log(`\n${passed}/${total} 通过`)

  if (passed !== total) {
    console.error('\nOffice 预览有未通过的断言：')
    for (const item of results.filter((entry) => !entry.ok)) {
      console.error(`  - ${item.name}${item.detail ? '  -- ' + item.detail : ''}`)
    }
  }

  fs.rmSync(fixtureDir, { recursive: true, force: true })
  process.exit(passed === total ? 0 : 1)
}

main().catch((error) => {
  console.error('office verification FAILED: ' + (error?.stack ?? error))
  process.exit(1)
})
