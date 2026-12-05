/**
 * Bridge to the `<webview>` elements that host website panes.
 *
 * The address bar, the breadcrumbs and the back/forward/reload actions all need
 * to reach the live `<webview>` DOM element, but they live in different
 * components. This module is the single registry: `WebPane` registers its
 * element keyed by pane id, and the action handlers look it up.
 *
 * Only meaningful in Electron. In a browser the panes are iframes and these
 * helpers report "not available" so callers fall back to store-level history.
 */

interface WebviewLike extends HTMLElement {
  goBack?: () => void
  goForward?: () => void
  reload?: () => void
  loadURL?: (url: string) => Promise<void> | void
  getURL?: () => string
  canGoBack?: () => boolean
  canGoForward?: () => boolean
}

const registry = new Map<string, WebviewLike>()

/** Register a pane's webview. Returns a disposer. */
export function registerWebview(paneId: string, element: WebviewLike): () => void {
  registry.set(paneId, element)
  return () => {
    if (registry.get(paneId) === element) registry.delete(paneId)
  }
}

export function getWebview(paneId: string): WebviewLike | undefined {
  return registry.get(paneId)
}

function call(paneId: string, method: keyof WebviewLike): boolean {
  const element = registry.get(paneId)
  const fn = element?.[method]
  if (typeof fn !== 'function') return false
  try {
    ;(fn as () => unknown).call(element)
    return true
  } catch {
    return false
  }
}

export function webviewBack(paneId: string): boolean {
  return call(paneId, 'goBack')
}

export function webviewForward(paneId: string): boolean {
  return call(paneId, 'goForward')
}

export function webviewReload(paneId: string): boolean {
  return call(paneId, 'reload')
}

/** Navigate an existing pane to a URL without remounting the element. */
export function webviewLoadURL(paneId: string, url: string): boolean {
  const element = registry.get(paneId)
  if (!element || typeof element.loadURL !== 'function') return false
  try {
    void element.loadURL(url)
    return true
  } catch {
    return false
  }
}

export function webviewCurrentUrl(paneId: string): string | undefined {
  const element = registry.get(paneId)
  if (!element || typeof element.getURL !== 'function') return undefined
  try {
    return element.getURL()
  } catch {
    return undefined
  }
}

/** True when at least one pane is currently backed by a webview. */
export function hasAnyWebview(): boolean {
  return registry.size > 0
}
