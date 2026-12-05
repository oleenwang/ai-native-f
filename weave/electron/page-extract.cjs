// Structured extraction.
//
// Two shapes cover most scraping work:
//   extract  — a list of records from repeated elements (cards, rows, items)
//   table    — a <table> as headers + rows
//
// Both run inside the guest page and return plain JSON, so the result can be
// written straight to disk. Selectors are evaluated in the page, never passed to
// any query engine outside it.

const clean = `
  const clean = (value) =>
    String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();
`

/**
 * Build the extraction script.
 *
 * spec = {
 *   root: 'css selector for each record',
 *   fields: { key: { selector?: string, attr?: string } },
 *   limit?: number
 * }
 *
 * A field without `selector` reads the record element itself; `attr` reads an
 * attribute (use `attr: 'text'` for its text content).
 */
function buildExtractScript(spec) {
  const root = String(spec?.root ?? '')
  const fields = spec?.fields ?? {}
  const limit = Math.min(Number(spec?.limit ?? 200) || 200, 1000)
  if (!root) throw new Error('extract 需要 root 选择器')
  if (!Object.keys(fields).length) throw new Error('extract 需要至少一个 field')

  return `
    (() => {
      ${clean}
      const rootSel = ${JSON.stringify(root)};
      const fieldSpec = ${JSON.stringify(fields)};
      const limit = ${limit};

      const roots = [...document.querySelectorAll(rootSel)].slice(0, limit);
      const rows = roots.map((node) => {
        const record = {};
        for (const [key, spec] of Object.entries(fieldSpec)) {
          const target = spec && spec.selector ? node.querySelector(spec.selector) : node;
          if (!target) { record[key] = null; continue; }
          const attr = spec && spec.attr;
          if (!attr || attr === 'text') record[key] = clean(target.innerText || target.textContent || '');
          else record[key] = clean(target.getAttribute(attr) || '');
        }
        return record;
      });

      return { count: rows.length, rows, root: rootSel };
    })()
  `
}

/** Build the table extraction script. */
function buildTableScript(selector) {
  const target = String(selector ?? 'table')
  return `
    (() => {
      ${clean}
      const sel = ${JSON.stringify(target)};
      let table = null;

      // An explicit selector is honoured; otherwise pick the table with the most
      // rows, which is usually the real data table rather than a layout artifact.
      const candidates = [...document.querySelectorAll(sel)];
      if (candidates.length === 1) table = candidates[0];
      else if (candidates.length > 1) {
        table = candidates.reduce((best, t) =>
          t.querySelectorAll('tr').length > best.querySelectorAll('tr').length ? t : best
        );
      }
      if (!table) return { ok: false, error: '页面上没有找到表格' };

      const rows = [...table.querySelectorAll('tr')].map((tr) =>
        [...tr.querySelectorAll('th,td')].map((cell) => clean(cell.innerText || cell.textContent || ''))
      );

      // Treat a leading row of <th> as the header when it exists.
      const headerRow = table.querySelector('thead tr') || (table.querySelector('tr th') ? table.querySelector('tr') : null);
      const headers = headerRow
        ? [...headerRow.querySelectorAll('th,td')].map((cell) => clean(cell.innerText || ''))
        : [];

      const body = headerRow ? rows.slice(1) : rows;
      return { ok: true, headers, rows: body, rowCount: body.length, selector: sel };
    })()
  `
}

/** Convert records to CSV with proper quoting. */
function toCsv(rows) {
  if (!Array.isArray(rows) || !rows.length) return ''
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row ?? {})))]
  const escape = (value) => {
    const text = value == null ? '' : String(value)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const lines = [columns.map(escape).join(',')]
  for (const row of rows) {
    lines.push(columns.map((key) => escape(row?.[key])).join(','))
  }
  return lines.join('\n') + '\n'
}

/** Convert records to JSON Lines. */
function toJsonl(rows) {
  return (rows ?? []).map((row) => JSON.stringify(row)).join('\n') + (rows?.length ? '\n' : '')
}

module.exports = { buildExtractScript, buildTableScript, toCsv, toJsonl }
