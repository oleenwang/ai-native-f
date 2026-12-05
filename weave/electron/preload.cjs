// Weave preload: the only bridge between the sandboxed renderer and the host.
//
// Keep this surface deliberately tiny. Everything exposed here is reachable by
// any script running in the renderer, so it must be a fixed, non-generic API —
// never `ipcRenderer` itself, never a way to reach arbitrary paths or modules.

const { contextBridge } = require('electron')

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
})
