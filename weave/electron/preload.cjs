// Weave preload: the only bridge between the sandboxed renderer and the host.
//
// Keep this surface deliberately tiny. Everything exposed here is reachable by
// any script running in the renderer, so it must be a fixed, non-generic API —
// never `ipcRenderer` itself, never a way to reach arbitrary paths or modules.
//
// The filesystem channels are narrow verbs, not a general "invoke this channel"
// escape hatch, and the main process independently re-checks every path.

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('weave', {
  /** Which runtime the renderer is inside, so the UI can adapt. */
  runtime: {
    platform: process.platform,
    isElectron: true,
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  },

  /** Read-only filesystem access for the file panes and the preview panel. */
  fs: {
    roots: () => ipcRenderer.invoke('weave:fs:roots'),
    list: (path) => ipcRenderer.invoke('weave:fs:list', path),
    stat: (path) => ipcRenderer.invoke('weave:fs:stat', path),
    read: (path, limit) => ipcRenderer.invoke('weave:fs:read', path, limit),
  },
})
