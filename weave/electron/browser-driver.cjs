// Browser driver: the main process's handle on the pages shown in web panes.
//
// Why this exists instead of a separate Playwright Chrome: P0.1 established
// that a webview guest is a full Chromium page that can be driven directly.
// Reusing it means the page the user watches IS the page the agent acts on —
// no second browser, no cookie syncing, no divergence.
//
// The renderer owns the pane → guest mapping (it knows which pane hosts which
// `<webview>`), so it registers the association here. Every primitive below
// resolves through that mapping and refuses unknown panes rather than guessing.

const { webContents } = require('electron')

/** paneId -> guest webContents id */
const paneToGuest = new Map()
/** guest webContents id -> the guest's webContents */
const guests = new Map()

/** Called from main when a webview attaches. */
function trackGuest(contents) {
  guests.set(contents.id, contents)
  contents.once('destroyed', () => {
    guests.delete(contents.id)
    for (const [paneId, guestId] of paneToGuest) {
      if (guestId === contents.id) paneToGuest.delete(paneId)
    }
  })
}

/** Renderer tells us which pane hosts which guest. */
function registerPane(paneId, guestId) {
  const id = Number(guestId)
  if (!Number.isFinite(id) || !guests.has(id)) {
    return { ok: false, error: `未知的 guest webContents：${guestId}` }
  }
  paneToGuest.set(String(paneId), id)
  return { ok: true }
}

function unregisterPane(paneId) {
  paneToGuest.delete(String(paneId))
  return { ok: true }
}

function guestFor(paneId) {
  const id = paneToGuest.get(String(paneId))
  if (id === undefined) return undefined
  const contents = guests.get(id)
  if (!contents || contents.isDestroyed()) return undefined
  return contents
}

/** Run an expression in the guest page and return its value. */
async function evaluate(paneId, expression) {
  const contents = guestFor(paneId)
  if (!contents) return { ok: false, error: '该窗格没有可驱动的网页' }
  if (typeof expression !== 'string' || !expression.trim()) {
    return { ok: false, error: '表达式为空' }
  }
  try {
    const value = await contents.executeJavaScript(expression, true)
    return { ok: true, value }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** Navigate the guest to a URL, subject to the domain policy. */
async function navigate(paneId, url) {
  const contents = guestFor(paneId)
  if (!contents) return { ok: false, error: '该窗格没有可驱动的网页' }

  const policy = require('./domain-policy.cjs')
  const verdict = policy.check(url)
  if (!verdict.ok) return { ok: false, error: verdict.error, code: verdict.code, host: verdict.host }

  try {
    // A superseded navigation rejects with ERR_ABORTED; that is expected.
    await contents.loadURL(url).catch(() => {})
    return { ok: true, url: contents.getURL() }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** Current URL and title of the guest. */
function state(paneId) {
  const contents = guestFor(paneId)
  if (!contents) return { ok: false, error: '该窗格没有可驱动的网页' }
  return { ok: true, url: contents.getURL(), title: contents.getTitle() }
}

/** Compact semantic view of the page, with indexed interactive elements. */
async function snapshot(paneId) {
  const { snapshot: build } = require('./page-snapshot.cjs')
  return build({ evaluate }, paneId)
}

/**
 * Act on an element previously tagged by a snapshot.
 *
 * Targeting by `data-weave-idx` keeps the model's reference and the DOM node in
 * sync: if the page re-rendered and the tag is gone, this fails explicitly
 * instead of clicking whatever happens to be at that position now.
 */
async function click(paneId, index) {
  const idx = Number(index)
  if (!Number.isFinite(idx)) return { ok: false, error: '需要元素序号' }
  const script = `
    (() => {
      const el = document.querySelector('[data-weave-idx="${idx}"]');
      if (!el) return { ok: false, error: '元素已失效，请重新读取页面' };
      el.scrollIntoView({ block: 'center' });
      el.click();
      return { ok: true, tag: el.tagName.toLowerCase() };
    })()
  `
  const result = await evaluate(paneId, script)
  return result.ok ? { ok: true, ...(result.value ?? {}) } : result
}

/** Type into an indexed input, replacing its current value. */
async function typeInto(paneId, index, text) {
  const idx = Number(index)
  if (!Number.isFinite(idx)) return { ok: false, error: '需要元素序号' }
  const payload = JSON.stringify(String(text ?? ''))
  const script = `
    (() => {
      const el = document.querySelector('[data-weave-idx="${idx}"]');
      if (!el) return { ok: false, error: '元素已失效，请重新读取页面' };
      el.focus();
      if ('value' in el) {
        el.value = ${payload};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag: el.tagName.toLowerCase() };
      }
      return { ok: false, error: '该元素不接受文本输入' };
    })()
  `
  const result = await evaluate(paneId, script)
  return result.ok ? { ok: true, ...(result.value ?? {}) } : result
}

/** Panes currently drivable. */
function listPanes() {
  return [...paneToGuest.keys()]
}

/** Structured extraction: repeated elements to records. */
async function extract(paneId, spec) {
  const { buildExtractScript } = require('./page-extract.cjs')
  let script
  try {
    script = buildExtractScript(spec)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  const result = await evaluate(paneId, script)
  if (!result.ok) return result
  return { ok: true, ...(result.value ?? {}) }
}

/** Table extraction: headers plus rows. */
async function table(paneId, selector) {
  const { buildTableScript } = require('./page-extract.cjs')
  const result = await evaluate(paneId, buildTableScript(selector))
  if (!result.ok) return result
  const value = result.value ?? {}
  if (value.ok === false) return { ok: false, error: value.error }
  return { ok: true, ...value }
}

/** Raw page content for saving: html, text, or the current title/url. */
async function capture(paneId, format) {
  const kind = String(format ?? 'text')
  if (kind === 'html') {
    const result = await evaluate(paneId, 'document.documentElement.outerHTML')
    return result.ok ? { ok: true, content: String(result.value ?? '') } : result
  }
  if (kind === 'text') {
    const result = await evaluate(paneId, 'document.body ? document.body.innerText : ""')
    return result.ok ? { ok: true, content: String(result.value ?? '') } : result
  }
  const contents = guestFor(paneId)
  if (!contents) return { ok: false, error: '该窗格没有可驱动的网页' }
  return { ok: false, error: `不支持的格式：${kind}` }
}

/** Detect an anti-bot challenge so the caller can ask the user to take over. */
async function challenge(paneId) {
  const { detect } = require('./page-challenge.cjs')
  return detect({ evaluate }, paneId)
}

/**
 * Fill several fields in one call.
 *
 * fields = [{ selector? | index?, value }]
 *
 * Either an explicit selector or an index from a snapshot. Values are set the
 * way a real input would receive them (input + change events), so frameworks
 * that listen for those see the change.
 */
async function fillForm(paneId, fields) {
  if (!Array.isArray(fields) || !fields.length) return { ok: false, error: '需要至少一个字段' }
  const payload = JSON.stringify(fields)
  const script = `
    (() => {
      const fields = ${payload};
      const results = [];
      for (const field of fields) {
        let el = null;
        if (field.selector) el = document.querySelector(field.selector);
        else if (field.index != null) el = document.querySelector('[data-weave-idx="' + field.index + '"]');
        if (!el) { results.push({ ok: false, error: '元素未找到', field }); continue; }
        el.focus();
        if ('value' in el) {
          el.value = String(field.value ?? '');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          results.push({ ok: true, tag: el.tagName.toLowerCase() });
        } else if (el.isContentEditable) {
          el.textContent = String(field.value ?? '');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          results.push({ ok: true, tag: el.tagName.toLowerCase() });
        } else {
          results.push({ ok: false, error: '该元素不接受输入' });
        }
      }
      return { filled: results.filter((r) => r.ok).length, total: results.length, results };
    })()
  `
  const result = await evaluate(paneId, script)
  if (!result.ok) return result
  return { ok: true, ...(result.value ?? {}) }
}

/**
 * Submit the form containing a target element.
 *
 * Prefers a real click on the submit control — that is exactly what a user does,
 * so validation, submit handlers and navigation all behave normally.
 * `requestSubmit` is only a fallback for forms without a clickable control.
 */
async function submit(paneId, target = {}) {
  const payload = JSON.stringify({
    selector: target.selector ?? null,
    index: target.index ?? null,
  })
  const script = `
    (() => {
      const t = ${payload};
      let el = null;
      if (t.selector) el = document.querySelector(t.selector);
      else if (t.index != null) el = document.querySelector('[data-weave-idx="' + t.index + '"]');

      // No explicit target: use the page's own submit control.
      if (!el) {
        el = document.querySelector('form button[type="submit"], form input[type="submit"], button[type="submit"]');
      }
      if (!el) return { ok: false, error: '没有找到可提交的表单' };

      const form = el.form || el.closest('form');
      el.focus();
      el.click();

      // A click normally navigates. If it did not, fall back to requestSubmit so
      // forms driven purely by JS handlers still fire.
      if (form && typeof form.requestSubmit === 'function') {
        setTimeout(() => {
          if (location.href === window.__weaveSubmitHref) {
            try { form.requestSubmit(); } catch (e) { /* ignore */ }
          }
        }, 150);
      }
      window.__weaveSubmitHref = location.href;
      return { ok: true, via: 'click', form: form ? (form.getAttribute('action') || location.href) : location.href };
    })()
  `
  const result = await evaluate(paneId, script)
  if (!result.ok) return result
  return { ok: true, ...(result.value ?? {}) }
}

module.exports = {
  trackGuest,
  registerPane,
  unregisterPane,
  evaluate,
  navigate,
  state,
  listPanes,
  snapshot,
  click,
  typeInto,
  extract,
  table,
  capture,
  challenge,
  fillForm,
  submit,
}
