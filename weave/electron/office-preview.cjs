// Office document preview content for the Electron main process.
//
// A `.docx` or `.xlsx` is a ZIP container of XML parts, not an opaque binary.
// `preview-extra.cjs` already reads the ZIP central directory and inflates
// entries (that is what archive listing is built on), so this module only owns
// the XML work: turn `word/document.xml` into headings and paragraphs, and the
// workbook parts into sheet names and cell tables.
//
// Design rules, in the same spirit as preview-extra.cjs:
//
//   1. No third-party parser. The XML here is machine-written and simple, and a
//      hand-written tokenizer keeps the preview free of a dependency — but it
//      is a *tokenizer*, not a regex split: attribute values are read as quoted
//      strings, so a `>` inside `w:val="a > b"` cannot end the tag early, and
//      self-closing elements (`<w:br/>`, `<sheet .../>`) are first-class.
//   2. Namespace prefixes are ignored, not assumed. `w:t`, `nsp:t` and `t` are
//      the same element to a reader that only wants text; documents in the wild
//      use whatever prefix their producer picked.
//   3. Bounded work. Only the parts a preview needs are inflated (with caps in
//      preview-extra), the XML walk stops at the display limits, and the table
//      cap stops *collecting* at 200 x 40 while still counting rows so the UI
//      can say how much is hidden.
//   4. A malformed document is a value: `{ ok: false, reason, error }`. A
//      preview must never throw across IPC or take the main process down.
//
// Every path is resolved through fs-service's allowlist before anything is read.

const path = require('node:path')
const fsService = require('./fs-service.cjs')
const previewExtra = require('./preview-extra.cjs')

/* ---------------------------------------------------------------------------
 * Limits
 *
 * These are display limits, not format limits: the preview shows a readable
 * prefix of a document and states what it left out.
 * ------------------------------------------------------------------------- */

const MAX_PARAGRAPHS = 500
const MAX_PARAGRAPH_CHARS = 2000
const MAX_HEADINGS = 100
const MAX_SHEETS = 12
const MAX_ROWS_PER_SHEET = 200
const MAX_COLUMNS_PER_SHEET = 40
const MAX_SHARED_STRINGS = 50_000
const MAX_SHARED_STRING_CHARS = 32 * 1024
/** Upper bound on shared-string characters kept in memory. */
const MAX_SHARED_TOTAL_CHARS = 4 * 1024 * 1024
/** Guard on tokens per XML part; a runaway part reports itself as truncated. */
const MAX_XML_TOKENS = 1_500_000
/** A cell's raw `<v>` text beyond this is not meaningful in a table cell. */
const MAX_CELL_CHARS = 1000

/* ---------------------------------------------------------------------------
 * XML tokenizer
 * ------------------------------------------------------------------------- */

function isXmlSpace(character) {
  return character === ' ' || character === '\t' || character === '\n' || character === '\r'
}

/** `w:t` → `t`. Prefixes carry no meaning for reading text. */
function localName(name) {
  const colon = String(name ?? '').indexOf(':')
  return colon >= 0 ? String(name).slice(colon + 1) : String(name ?? '')
}

function decodeXmlEntities(text) {
  if (text.indexOf('&') < 0) return text
  return text.replace(/&(#x[0-9A-Fa-f]+|#\d+|amp|lt|gt|quot|apos);/g, (match, body) => {
    switch (body) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default:
        break
    }
    const codePoint = body[1] === 'x' || body[1] === 'X'
      ? Number.parseInt(body.slice(2), 16)
      : Number.parseInt(body.slice(1), 10)
    if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match
    try {
      return String.fromCodePoint(codePoint)
    } catch {
      return match
    }
  })
}

/** Attribute value by local name: `w:val` is found by asking for `val`. */
function attr(attrs, wanted) {
  if (!attrs) return undefined
  if (Object.prototype.hasOwnProperty.call(attrs, wanted)) return attrs[wanted]
  for (const key of Object.keys(attrs)) {
    if (localName(key) === wanted) return attrs[key]
  }
  return undefined
}

/**
 * Tokenise XML, one token at a time.
 *
 * Yields:
 *   { type: 'open', name, localName, attrs, selfClosing }
 *   { type: 'close', name, localName }
 *   { type: 'text', text }
 *
 * Comments, processing instructions and DOCTYPE are skipped; CDATA becomes
 * text. Callers can `break` at any point, which is how the display caps keep a
 * large part from being walked to the end.
 */
function* xmlTokens(source) {
  const length = source.length
  let index = 0

  while (index < length) {
    const tagStart = source.indexOf('<', index)
    if (tagStart < 0) {
      yield { type: 'text', text: decodeXmlEntities(source.slice(index)) }
      return
    }
    if (tagStart > index) yield { type: 'text', text: decodeXmlEntities(source.slice(index, tagStart)) }
    if (tagStart + 1 >= length) return

    const marker = source[tagStart + 1]

    if (marker === '!') {
      if (source.startsWith('<!--', tagStart)) {
        const end = source.indexOf('-->', tagStart + 4)
        index = end < 0 ? length : end + 3
        continue
      }
      if (source.startsWith('<![CDATA[', tagStart)) {
        const end = source.indexOf(']]>', tagStart + 9)
        yield { type: 'text', text: source.slice(tagStart + 9, end < 0 ? length : end) }
        index = end < 0 ? length : end + 3
        continue
      }
      // DOCTYPE (Office XML has none, but a hand-written fixture might).
      const end = source.indexOf('>', tagStart + 2)
      index = end < 0 ? length : end + 1
      continue
    }

    if (marker === '?') {
      const end = source.indexOf('?>', tagStart + 2)
      index = end < 0 ? length : end + 2
      continue
    }

    if (marker === '/') {
      const end = source.indexOf('>', tagStart + 2)
      if (end < 0) return
      const rawName = source.slice(tagStart + 2, end).trim()
      yield { type: 'close', name: rawName, localName: localName(rawName) }
      index = end + 1
      continue
    }

    // Open tag: name, then attributes read as quoted strings.
    let cursor = tagStart + 1
    while (
      cursor < length &&
      !isXmlSpace(source[cursor]) &&
      source[cursor] !== '>' &&
      source[cursor] !== '/'
    ) {
      cursor += 1
    }
    const rawName = source.slice(tagStart + 1, cursor)
    const attrs = {}
    let selfClosing = false

    while (cursor < length) {
      const character = source[cursor]

      if (isXmlSpace(character)) {
        cursor += 1
        continue
      }
      if (character === '>') {
        cursor += 1
        break
      }
      if (character === '/') {
        if (source[cursor + 1] === '>') {
          selfClosing = true
          cursor += 2
          break
        }
        cursor += 1
        continue
      }

      const nameStart = cursor
      while (
        cursor < length &&
        !isXmlSpace(source[cursor]) &&
        source[cursor] !== '=' &&
        source[cursor] !== '>' &&
        source[cursor] !== '/'
      ) {
        cursor += 1
      }
      const attributeName = source.slice(nameStart, cursor)
      while (cursor < length && isXmlSpace(source[cursor])) cursor += 1

      let value = ''
      if (source[cursor] === '=') {
        cursor += 1
        while (cursor < length && isXmlSpace(source[cursor])) cursor += 1
        const quote = source[cursor]
        if (quote === '"' || quote === "'") {
          const end = source.indexOf(quote, cursor + 1)
          if (end < 0) return
          value = decodeXmlEntities(source.slice(cursor + 1, end))
          cursor = end + 1
        } else {
          const valueStart = cursor
          while (cursor < length && !isXmlSpace(source[cursor]) && source[cursor] !== '>') cursor += 1
          value = decodeXmlEntities(source.slice(valueStart, cursor))
        }
      }

      if (attributeName) attrs[attributeName] = value
      else cursor += 1
    }

    yield { type: 'open', name: rawName, localName: localName(rawName), attrs, selfClosing }
    index = cursor
  }
}

/* ---------------------------------------------------------------------------
 * Text metrics
 * ------------------------------------------------------------------------- */

const CJK_PATTERN =
  /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/

/**
 * Count words the way a Chinese/English mixed document is counted: every CJK
 * character is one word (that is what "字数" means for them) and every run of
 * non-space, non-CJK characters is one word.
 */
function countWords(text) {
  if (!text) return 0
  let words = 0
  let inLatinRun = false
  for (const character of text) {
    if (CJK_PATTERN.test(character)) {
      words += 1
      inLatinRun = false
      continue
    }
    if (/\s/.test(character)) {
      inLatinRun = false
      continue
    }
    if (!inLatinRun) {
      words += 1
      inLatinRun = true
    }
  }
  return words
}

/* ---------------------------------------------------------------------------
 * DOCX
 * ------------------------------------------------------------------------- */

/** `Heading2` / `标题2` / an outline level of 1 → a heading level, else 0. */
function headingLevelFor(style, outlineLevel) {
  const named = /^(?:heading|标题)\s*([1-9])$/i.exec(String(style ?? '').trim())
  if (named) return Number(named[1])
  if (/^title$/i.test(String(style ?? '').trim())) return 1
  if (outlineLevel >= 1 && outlineLevel <= 9) return outlineLevel
  return 0
}

/** Collapse intra-line runs of spaces/tabs; keep explicit line breaks. */
function normaliseParagraphText(raw) {
  return raw
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .trim()
}

/**
 * Walk `word/document.xml`.
 *
 * Text lives in `<w:t>` runs; a paragraph is a `<w:p>`; the style and outline
 * level of a paragraph are in its `<w:pPr>` (`<w:pStyle>`, `<w:outlineLvl>`).
 * Formatting marks that a reader should see as characters — `<w:tab/>`,
 * `<w:br/>`, `<w:cr/>` — become a space / newline. Field instructions
 * (`<w:instrText>`) and deleted text (`<w:delText>`) are not `<w:t>`, so they
 * are ignored, which is what a reader shows.
 *
 * @param {string} xml
 * @returns {{ paragraphs: string[], headings: {level: number, text: string}[], blocks: object[], truncated: boolean }}
 */
function parseDocxDocument(xml) {
  const paragraphs = []
  const headings = []
  const blocks = []
  let truncated = false

  let inParagraph = false
  let inText = false
  let style = ''
  let outlineLevel = 0
  let buffer = ''
  let textTruncated = false

  const append = (text) => {
    if (!text) return
    if (buffer.length >= MAX_PARAGRAPH_CHARS) {
      textTruncated = true
      return
    }
    const room = MAX_PARAGRAPH_CHARS - buffer.length
    buffer += text.length > room ? text.slice(0, room) : text
    if (text.length > room) textTruncated = true
  }

  const finishParagraph = () => {
    inParagraph = false
    inText = false
    const text = normaliseParagraphText(buffer)
    buffer = ''
    if (!text) return
    if (paragraphs.length >= MAX_PARAGRAPHS) {
      truncated = true
      return
    }

    paragraphs.push(text)
    const level = headingLevelFor(style, outlineLevel)
    if (level > 0) {
      blocks.push({ type: 'heading', level, text })
      if (headings.length < MAX_HEADINGS) headings.push({ level, text })
    } else {
      blocks.push({ type: 'paragraph', text })
    }
    if (textTruncated) truncated = true
  }

  for (const token of xmlTokens(xml)) {
    if (token.type === 'open') {
      const name = token.localName

      if (name === 'p') {
        // A paragraph inside a paragraph is a text box in practice; treat its
        // content as part of the current paragraph instead of resetting it.
        if (inParagraph) continue
        inParagraph = true
        inText = false
        style = ''
        outlineLevel = 0
        buffer = ''
        textTruncated = false
        continue
      }
      if (!inParagraph) continue

      if (name === 'pStyle') {
        style = attr(token.attrs, 'val') ?? ''
        continue
      }
      if (name === 'outlineLvl') {
        const value = Number(attr(token.attrs, 'val'))
        if (Number.isFinite(value) && value >= 0) outlineLevel = value + 1
        continue
      }
      if (name === 't') {
        inText = !token.selfClosing
        continue
      }
      if (name === 'tab' || name === 'ptab') {
        append(' ')
        continue
      }
      if (name === 'br' || name === 'cr') {
        append('\n')
        continue
      }
      continue
    }

    if (token.type === 'close') {
      const name = token.localName
      if (name === 't') {
        inText = false
        continue
      }
      if (name === 'p' && inParagraph) {
        finishParagraph()
        if (truncated) break
      }
      continue
    }

    if (inText && inParagraph) append(token.text)
  }

  return { paragraphs, headings, blocks, truncated }
}

/** `docProps/core.xml` → `<dc:title>`, if the document has one. */
function extractCoreTitle(coreXml) {
  if (!coreXml) return null
  let inTitle = false
  let text = ''
  for (const token of xmlTokens(coreXml.toString('utf8'))) {
    if (token.type === 'open') {
      if (token.localName === 'title') inTitle = !token.selfClosing
      continue
    }
    if (token.type === 'close') {
      if (token.localName === 'title') inTitle = false
      continue
    }
    if (inTitle) {
      text += token.text
      if (text.length > 400) break
    }
  }
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed ? trimmed.slice(0, 200) : null
}

/**
 * Headings and paragraphs of a Word document.
 *
 * @param {string} target
 * @returns {Promise<{
 *   ok: boolean, format?: 'docx', path?: string, size?: number,
 *   title?: string | null, paragraphs?: string[], headings?: {level: number, text: string}[],
 *   blocks?: {type: string, level?: number, text: string}[],
 *   wordCount?: number, charCount?: number, truncated?: boolean,
 *   reason?: string, error?: string
 * }>}
 */
async function docxInfo(target) {
  const extension = path.extname(String(target ?? '')).toLowerCase()
  if (extension !== '.docx') {
    return { ok: false, reason: 'not-a-docx', error: '不是 .docx 文件' }
  }

  const safe = fsService.resolveSafe(target)
  if (!safe.ok) return { ok: false, reason: 'not-allowed', error: safe.reason }

  const container = await previewExtra.extractZipEntries(safe.path, [
    'word/document.xml',
    'docProps/core.xml',
  ])
  if (!container.ok) {
    return {
      ok: false,
      format: 'docx',
      reason: container.reason ?? 'unreadable',
      error: container.error ?? '读不到 docx 的容器',
      size: container.size,
    }
  }

  const documentXml = container.entries.get('word/document.xml')
  if (!documentXml) {
    return {
      ok: false,
      format: 'docx',
      reason: 'not-a-docx',
      error: 'docx 里找不到 word/document.xml（可能不是 Word 文档或文件已损坏）',
      size: container.size,
    }
  }

  let document
  try {
    document = parseDocxDocument(documentXml.toString('utf8'))
  } catch (error) {
    return {
      ok: false,
      format: 'docx',
      reason: 'unreadable-xml',
      error: `文档 XML 解析失败：${error.message}`,
      size: container.size,
    }
  }

  const title = extractCoreTitle(container.entries.get('docProps/core.xml')) ?? document.headings[0]?.text ?? null
  const charCount = document.paragraphs.reduce((sum, paragraph) => sum + paragraph.length, 0)

  return {
    ok: true,
    format: 'docx',
    path: container.path,
    size: container.size,
    title,
    paragraphs: document.paragraphs,
    headings: document.headings,
    blocks: document.blocks,
    wordCount: countWords(document.paragraphs.join('\n')),
    charCount,
    truncated: document.truncated,
  }
}

/* ---------------------------------------------------------------------------
 * XLSX
 * ------------------------------------------------------------------------- */

/** `A` → 1, `AB` → 28. Returns 0 for a reference we cannot read. */
function columnIndexFromRef(ref) {
  const match = /^([A-Za-z]{1,3})\d*$/.exec(String(ref ?? '').trim())
  if (!match) return 0
  let value = 0
  for (const character of match[1].toUpperCase()) {
    value = value * 26 + (character.charCodeAt(0) - 64)
  }
  return value
}

/**
 * `xl/workbook.xml` → sheet names in workbook order, each with the relationship
 * id that points at its worksheet part.
 */
function parseWorkbook(xml) {
  const sheets = []
  for (const token of xmlTokens(xml)) {
    if (token.type !== 'open' || token.localName !== 'sheet') continue
    const name = (attr(token.attrs, 'name') ?? '').trim()
    sheets.push({
      name: name ? name.slice(0, 120) : `Sheet${sheets.length + 1}`,
      relationshipId: attr(token.attrs, 'id') ?? null,
      sheetId: attr(token.attrs, 'sheetId') ?? null,
    })
  }
  return sheets
}

/** `xl/_rels/workbook.xml.rels` → relationship id → target part. */
function parseRelationships(buffer) {
  const byId = new Map()
  if (!buffer) return byId
  for (const token of xmlTokens(buffer.toString('utf8'))) {
    if (token.type !== 'open' || token.localName !== 'Relationship') continue
    const id = attr(token.attrs, 'Id') ?? attr(token.attrs, 'id')
    const target = attr(token.attrs, 'Target') ?? attr(token.attrs, 'target')
    if (!id || !target) continue
    const type = attr(token.attrs, 'Type') ?? ''
    // A workbook relationship can point at styles/theme too; only worksheets
    // are sheet parts.
    if (type && !/\/worksheet$/i.test(type)) continue
    byId.set(id, target)
  }
  return byId
}

/**
 * Worksheet part path. The relationship target is authoritative; the positional
 * `worksheets/sheetN.xml` is the fallback Excel itself uses when the rels part
 * is missing.
 */
function resolveSheetPart(sheet, relationships, index) {
  const fallback = `xl/worksheets/sheet${index + 1}.xml`
  const target = sheet.relationshipId ? relationships.get(sheet.relationshipId) : null
  if (!target) return fallback

  let normalised = path.posix.normalize(String(target).replace(/\\/g, '/'))
  if (normalised.startsWith('/')) normalised = normalised.slice(1)
  if (normalised.startsWith('../')) return fallback
  if (!/^xl\//i.test(normalised)) normalised = `xl/${normalised}`
  return normalised
}

/**
 * `xl/sharedStrings.xml` → the string table.
 *
 * One `<si>` is one string and may be split across rich-text runs `<r><t>`; the
 * runs are concatenated. Phonetic runs (`<rPh>`) are *not* part of the value, so
 * their subtree is skipped — otherwise a Japanese furigana annotation would be
 * appended to the cell.
 */
function parseSharedStrings(buffer) {
  const strings = []
  let truncated = false
  if (!buffer) return { strings, truncated }

  let current = null
  let inText = false
  let skipDepth = 0
  let totalChars = 0

  for (const token of xmlTokens(buffer.toString('utf8'))) {
    if (skipDepth > 0) {
      if (token.type === 'open' && !token.selfClosing) skipDepth += 1
      else if (token.type === 'close') skipDepth -= 1
      continue
    }

    if (token.type === 'open') {
      const name = token.localName
      if (name === 'rPh' || name === 'phoneticPr') {
        if (!token.selfClosing) skipDepth = 1
        continue
      }
      if (name === 'si') {
        current = ''
        continue
      }
      if (name === 't' && current !== null) {
        inText = !token.selfClosing
      }
      continue
    }

    if (token.type === 'close') {
      const name = token.localName
      if (name === 't') {
        inText = false
        continue
      }
      if (name === 'si' && current !== null) {
        strings.push(current)
        current = null
        if (strings.length >= MAX_SHARED_STRINGS) {
          truncated = true
          break
        }
      }
      continue
    }

    if (inText && current !== null) {
      const room = MAX_SHARED_STRING_CHARS - current.length
      if (room <= 0) {
        truncated = true
        continue
      }
      current += token.text.length > room ? token.text.slice(0, room) : token.text
      if (token.text.length > room) truncated = true
      totalChars += token.text.length
      if (totalChars > MAX_SHARED_TOTAL_CHARS) {
        truncated = true
        break
      }
    }
  }

  return { strings, truncated }
}

/** Resolve one `<c>` to display text. Numeric and date cells keep their raw form. */
function resolveCellValue(cell, sharedStrings) {
  const type = cell.type

  if (type === 'inlineStr') return cell.inlineText || cell.valueText
  if (type === 's') {
    const index = Number(cell.valueText)
    if (!Number.isInteger(index) || index < 0) return ''
    const value = sharedStrings[index]
    return value === undefined ? '' : value
  }
  if (type === 'b') {
    if (cell.valueText === '1') return 'TRUE'
    if (cell.valueText === '0') return 'FALSE'
    return cell.valueText
  }
  // 'str' (formula text), 'e' (error), 'n' and plain numbers all display as
  // their cached value. Date serials are deliberately not converted here.
  return cell.valueText
}

/**
 * Walk one worksheet part.
 *
 * Cells are placed by `<c r="C3">` reference, so a spreadsheet with gaps still
 * lines up. Collection stops at the row cap but the walk keeps counting rows
 * until `</sheetData>` (bounded by the token cap) — that is what lets the UI
 * say "还有 N 行未显示" instead of guessing.
 *
 * @param {string} xml
 * @param {string[]} sharedStrings
 * @returns {{ rows: string[][], truncated: boolean, totalRows: number | null, rowCount: number }}
 */
function parseWorksheet(xml, sharedStrings) {
  const rows = []
  let lastRowNumber = 0
  let overflow = false
  let columnOverflow = false
  let tokenLimited = false
  let tokens = 0

  let row = null
  let rowNumber = 0
  let lastColumn = 0
  let cell = null
  let inSheetData = false

  for (const token of xmlTokens(xml)) {
    tokens += 1
    if (tokens > MAX_XML_TOKENS) {
      tokenLimited = true
      break
    }

    if (token.type === 'open') {
      const name = token.localName

      if (name === 'sheetData') {
        inSheetData = !token.selfClosing
        continue
      }
      if (!inSheetData) continue

      if (name === 'row') {
        const declared = Number(attr(token.attrs, 'r'))
        rowNumber = Number.isFinite(declared) && declared > 0 ? declared : rowNumber + 1
        if (rowNumber > lastRowNumber) lastRowNumber = rowNumber
        if (rowNumber > MAX_ROWS_PER_SHEET) {
          overflow = true
          row = null
          continue
        }
        row = []
        rows[rowNumber - 1] = row
        lastColumn = 0
        if (token.selfClosing) row = null
        continue
      }

      if (name === 'c') {
        if (!row) continue
        const referencedColumn = columnIndexFromRef(attr(token.attrs, 'r'))
        lastColumn = referencedColumn > 0 ? referencedColumn : lastColumn + 1
        cell = {
          column: lastColumn,
          type: attr(token.attrs, 't') ?? null,
          valueText: '',
          inlineText: '',
          inValue: false,
          inText: false,
          skipDepth: 0,
        }
        if (lastColumn > MAX_COLUMNS_PER_SHEET) columnOverflow = true
        if (token.selfClosing) cell = null
        continue
      }

      if (!cell) continue

      if (cell.skipDepth > 0) {
        if (!token.selfClosing) cell.skipDepth += 1
        continue
      }
      if (name === 'rPh' || name === 'phoneticPr') {
        if (!token.selfClosing) cell.skipDepth = 1
        continue
      }
      if (name === 'v') {
        cell.inValue = !token.selfClosing
        continue
      }
      if (name === 'is') {
        cell.inText = false
        continue
      }
      if (name === 't') {
        cell.inText = !token.selfClosing
        continue
      }
      continue
    }

    if (token.type === 'close') {
      const name = token.localName

      if (name === 'sheetData') {
        inSheetData = false
        continue
      }
      if (name === 'row') {
        row = null
        continue
      }
      if (name === 'c') {
        if (!row || !cell) {
          cell = null
          continue
        }
        if (cell.skipDepth > 0) cell.skipDepth -= 1
        if (cell.column <= MAX_COLUMNS_PER_SHEET) {
          const value = resolveCellValue(cell, sharedStrings)
          const index = cell.column - 1
          while (row.length < index) row.push('')
          row[index] = value
        }
        cell = null
        continue
      }
      if (!cell) continue
      if (cell.skipDepth > 0) {
        cell.skipDepth -= 1
        continue
      }
      if (name === 'v') {
        cell.inValue = false
        continue
      }
      if (name === 't') {
        cell.inText = false
      }
      continue
    }

    if (!cell) continue
    if (cell.inValue) {
      if (cell.valueText.length < MAX_CELL_CHARS) cell.valueText += token.text
    } else if (cell.inText) {
      if (cell.inlineText.length < MAX_CELL_CHARS) cell.inlineText += token.text
    }
  }

  // Densify: rows are indexed by their number, so gaps become empty rows.
  const dense = []
  const rowLimit = Math.min(rows.length, MAX_ROWS_PER_SHEET)
  let width = 0
  for (let index = 0; index < rowLimit; index += 1) {
    const line = rows[index] ?? []
    dense.push(line)
    if (line.length > width) width = line.length
  }
  width = Math.min(width, MAX_COLUMNS_PER_SHEET)

  const table = dense.map((line) => {
    const padded = line.slice(0, width)
    while (padded.length < width) padded.push('')
    return padded
  })

  // A worksheet usually records far more rows than it has data in; trailing
  // blank rows are not content, so they are not rendered.
  while (table.length > 0 && table[table.length - 1].every((value) => value === '')) {
    table.pop()
  }

  const truncated = overflow || columnOverflow || tokenLimited
  const totalRows = tokenLimited ? null : overflow ? lastRowNumber : table.length

  return {
    rows: table,
    truncated,
    totalRows,
    rowCount: lastRowNumber,
    columnsTruncated: columnOverflow,
  }
}

/**
 * Sheet names, shared strings and cell tables of an Excel workbook.
 *
 * @param {string} target
 * @returns {Promise<{
 *   ok: boolean, format?: 'xlsx', path?: string, size?: number,
 *   sheets?: { name: string, rows: string[][], truncated: boolean, totalRows: number | null, error?: string }[],
 *   sheetCount?: number, sheetsTruncated?: boolean, sharedStringsTruncated?: boolean,
 *   reason?: string, error?: string
 * }>}
 */
async function xlsxInfo(target) {
  const extension = path.extname(String(target ?? '')).toLowerCase()
  if (extension !== '.xlsx') {
    return { ok: false, reason: 'not-an-xlsx', error: '不是 .xlsx 文件' }
  }

  const safe = fsService.resolveSafe(target)
  if (!safe.ok) return { ok: false, reason: 'not-allowed', error: safe.reason }

  const container = await previewExtra.extractZipEntries(safe.path, [
    'xl/workbook.xml',
    'xl/sharedStrings.xml',
    'xl/_rels/workbook.xml.rels',
  ])
  if (!container.ok) {
    return {
      ok: false,
      format: 'xlsx',
      reason: container.reason ?? 'unreadable',
      error: container.error ?? '读不到 xlsx 的容器',
      size: container.size,
    }
  }

  const workbookXml = container.entries.get('xl/workbook.xml')
  if (!workbookXml) {
    return {
      ok: false,
      format: 'xlsx',
      reason: 'not-an-xlsx',
      error: 'xlsx 里找不到 xl/workbook.xml（可能不是 Excel 工作簿或文件已损坏）',
      size: container.size,
    }
  }

  let workbookSheets
  try {
    workbookSheets = parseWorkbook(workbookXml.toString('utf8'))
  } catch (error) {
    return {
      ok: false,
      format: 'xlsx',
      reason: 'unreadable-xml',
      error: `工作簿 XML 解析失败：${error.message}`,
      size: container.size,
    }
  }

  if (workbookSheets.length === 0) {
    return {
      ok: true,
      format: 'xlsx',
      path: container.path,
      size: container.size,
      sheets: [],
      sheetCount: 0,
      sheetsTruncated: false,
      sharedStringsTruncated: false,
    }
  }

  const relationships = parseRelationships(container.entries.get('xl/_rels/workbook.xml.rels'))
  const visibleSheets = workbookSheets.slice(0, MAX_SHEETS)
  const partPaths = visibleSheets.map((sheet, index) => resolveSheetPart(sheet, relationships, index))

  const parts = await previewExtra.extractZipEntries(safe.path, partPaths)
  if (!parts.ok) {
    return {
      ok: false,
      format: 'xlsx',
      reason: parts.reason ?? 'unreadable',
      error: parts.error ?? '读不到工作表 XML',
      size: container.size,
    }
  }

  const shared = parseSharedStrings(container.entries.get('xl/sharedStrings.xml'))

  const sheets = visibleSheets.map((sheet, index) => {
    const xml = parts.entries.get(partPaths[index])
    if (!xml) {
      return {
        name: sheet.name,
        rows: [],
        truncated: false,
        columnsTruncated: false,
        totalRows: 0,
        error: `找不到工作表 XML（${partPaths[index]}），文件可能已损坏`,
      }
    }
    try {
      const parsed = parseWorksheet(xml.toString('utf8'), shared.strings)
      return {
        name: sheet.name,
        rows: parsed.rows,
        truncated: parsed.truncated,
        columnsTruncated: parsed.columnsTruncated,
        totalRows: parsed.totalRows,
      }
    } catch (error) {
      return {
        name: sheet.name,
        rows: [],
        truncated: false,
        columnsTruncated: false,
        totalRows: 0,
        error: `工作表 XML 解析失败：${error.message}`,
      }
    }
  })

  return {
    ok: true,
    format: 'xlsx',
    path: container.path,
    size: container.size,
    sheets,
    sheetCount: workbookSheets.length,
    sheetsTruncated: workbookSheets.length > visibleSheets.length,
    sharedStringsTruncated: shared.truncated,
  }
}

module.exports = {
  docxInfo,
  xlsxInfo,
  countWords,
  parseDocxDocument,
  parseWorksheet,
  parseWorkbook,
  parseSharedStrings,
  columnIndexFromRef,
  MAX_PARAGRAPHS,
  MAX_PARAGRAPH_CHARS,
  MAX_ROWS_PER_SHEET,
  MAX_COLUMNS_PER_SHEET,
  MAX_SHEETS,
}
