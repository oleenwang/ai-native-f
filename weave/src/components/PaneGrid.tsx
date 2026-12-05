import { useCallback, useEffect, useRef, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { FilePane, WebPane, LocationBar } from './Pane'
import { describeLocationForAction } from '../core/actions'
import { basename } from '../core/location'

/**
 * Pane grid with draggable splitters.
 *
 * Dragging renders a full-viewport shade above the panes. Without it, moving
 * the pointer across a web pane hands the mouse events to the iframe's
 * document and the drag stalls — the shade keeps every move on our page.
 */
export default function PaneGrid() {
  const state = useStoreSnapshot()
  const gridRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ index: number; startX: number; weights: number[] } | null>(null)
  const panesRef = useRef(state.panes)
  panesRef.current = state.panes
  const [dragging, setDragging] = useState(false)

  const beginDrag = useCallback((index: number, clientX: number) => {
    const snapshot = store.getSnapshot()
    const panes = snapshot.panes
    dragRef.current = {
      index,
      startX: clientX,
      weights: panes.map((p) => snapshot.layouts[p.id] ?? 1 / panes.length),
    }
    setDragging(true)
  }, [])

  const moveDrag = useCallback((clientX: number) => {
    const drag = dragRef.current
    const grid = gridRef.current
    if (!drag || !grid) return

    const count = panesRef.current.length
    const total = grid.clientWidth - (count - 1) * 6
    if (total <= 0) return

    const delta = (clientX - drag.startX) / total
    const pair = drag.weights[drag.index] + drag.weights[drag.index + 1]
    const min = 0.12
    const left = Math.max(min, Math.min(pair - min, drag.weights[drag.index] + delta))

    const next = [...drag.weights]
    next[drag.index] = left
    next[drag.index + 1] = pair - left

    const layouts: Record<string, number> = {}
    panesRef.current.forEach((pane, i) => {
      layouts[pane.id] = next[i] ?? 1 / count
    })
    store.setLayouts(layouts)
  }, [])

  const endDrag = useCallback(() => {
    dragRef.current = null
    setDragging(false)
  }, [])

  // Escape cancels a drag in progress.
  useEffect(() => {
    if (!dragging) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') endDrag()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dragging, endDrag])

  return (
    <div className="panegrid" ref={gridRef}>
      {state.panes.map((pane, index) => {
        const active = pane.id === state.activePaneId
        const title =
          pane.kind === 'web'
            ? `🌐 ${pane.web?.title || describeLocationForAction(pane.location)}`
            : `📁 ${basename(pane.files?.path ?? '') || '此电脑'}`

        return (
          <div key={pane.id} style={{ display: 'contents' }}>
            <div
              className={`pane${active ? ' pane--active' : ''}`}
              style={{ flexGrow: state.layouts[pane.id] ?? 1, flexBasis: 0 }}
              onMouseDown={() => store.setActivePane(pane.id)}
            >
              <div className="pane__toolbar">
                <span className="pane__title" title={describeLocationForAction(pane.location)}>
                  {title}
                </span>
                <button
                  className="iconbtn"
                  title="在文件夹/网站间切换 (Ctrl+Tab)"
                  onClick={() => {
                    store.setActivePane(pane.id)
                    store.togglePaneMode()
                  }}
                >
                  {pane.kind === 'files' ? '🌐' : '📁'}
                </button>
                <button
                  className="iconbtn"
                  title="分栏"
                  onClick={() => {
                    store.setActivePane(pane.id)
                    store.splitPane()
                  }}
                >
                  ⫽
                </button>
                <button
                  className="iconbtn"
                  title="关闭窗格"
                  disabled={state.panes.length <= 1}
                  onClick={() => store.closePane(pane.id)}
                >
                  ✕
                </button>
              </div>

              <LocationBar pane={pane} />

              {pane.kind === 'files' ? <FilePane pane={pane} /> : <WebPane pane={pane} />}
            </div>

            {index < state.panes.length - 1 && (
              <div
                className="splitter"
                title="拖动调整宽度"
                onMouseDown={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  beginDrag(index, event.clientX)
                }}
              />
            )}
          </div>
        )
      })}

      {dragging && (
        <div
          className="dragshade"
          onMouseMove={(event) => moveDrag(event.clientX)}
          onMouseUp={endDrag}
          onMouseLeave={endDrag}
        />
      )}
    </div>
  )
}
