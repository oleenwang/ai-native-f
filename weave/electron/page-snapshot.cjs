// Semantic page snapshot.
//
// The agent must not receive raw DOM: a single page is easily tens of thousands
// of tokens. Instead this produces a compact, addressable view:
//
//   - title, url, and a trimmed run of visible text
//   - the interactive elements that can actually be acted on, each tagged with
//     `data-weave-idx` so a later click/type can target it without a selector
//
// Tagging the live DOM is deliberate: the index the model sees and the element
// the next command hits are the same node, even if the page re-renders around
// it between the two calls (a re-render drops the tag, and the command then
// fails loudly rather than acting on the wrong element).

const SNAPSHOT_SCRIPT = `
(() => {
  const MAX_ELEMENTS = 120;
  const MAX_TEXT = 3000;
  const TEXT_CAP = 80;

  const clean = (value) =>
    String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();

  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    if (Number(style.opacity) === 0) return false;
    return true;
  };

  const selector = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [onclick]';
  const found = [];
  const seen = new Set();

  for (const el of document.querySelectorAll(selector)) {
    if (found.length >= MAX_ELEMENTS) break;
    if (seen.has(el)) continue;
    seen.add(el);
    if (!isVisible(el)) continue;

    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && type === 'hidden') continue;

    const idx = found.length;
    el.setAttribute('data-weave-idx', String(idx));

    const entry = {
      i: idx,
      tag,
      text: clean(
        el.innerText ||
        el.value ||
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('name') ||
        ''
      ).slice(0, TEXT_CAP),
    };
    if (type) entry.type = type;
    if (el.getAttribute('role')) entry.role = el.getAttribute('role');
    if (tag === 'a' && el.getAttribute('href')) entry.href = clean(el.getAttribute('href')).slice(0, 200);
    if (el.getAttribute('name')) entry.name = clean(el.getAttribute('name')).slice(0, 60);
    if (el.getAttribute('placeholder')) entry.ph = clean(el.getAttribute('placeholder')).slice(0, 60);
    if (el.disabled) entry.disabled = true;
    if (el.checked != null) entry.checked = Boolean(el.checked);

    found.push(entry);
  }

  const headings = [...document.querySelectorAll('h1,h2,h3')]
    .filter(isVisible)
    .slice(0, 20)
    .map((h) => clean(h.innerText).slice(0, TEXT_CAP))
    .filter(Boolean);

  const bodyText = clean(document.body ? document.body.innerText : '').slice(0, MAX_TEXT);

  return {
    url: location.href,
    title: document.title,
    headings,
    text: bodyText,
    elements: found,
    truncated: found.length >= MAX_ELEMENTS,
  };
})()
`

/**
 * Run the snapshot in the guest page.
 *
 * @param {{ evaluate: (paneId: string, expression: string) => Promise<{ ok: boolean, value?: unknown, error?: string }> }} driver
 * @param {string} paneId
 */
async function snapshot(driver, paneId) {
  const result = await driver.evaluate(paneId, SNAPSHOT_SCRIPT)
  if (!result.ok) return result
  return { ok: true, snapshot: result.value }
}

module.exports = { snapshot, SNAPSHOT_SCRIPT }
