import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'

export default defineConfig({
  root: __dirname,
  // Relative asset paths: the same build must load over http (prototype) and
  // over file:// (Electron main window). An absolute base breaks the latter.
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      /* React → Preact。
       *
       * React 的运行时（react + react-dom）压缩后约 140KB，而 Preact 的兼容层
       * 只有 30KB 左右 —— 这是首屏包最大的一块，也是唯一一块"我们的代码一行
       * 没变、却占了一半体积"的部分。
       *
       * 走 `preact/compat` 而不是改所有 import：组件代码继续写 React API，
       * 由别名在构建期换掉。代价是兼容层要覆盖我们用到的全部 API ——
       * useSyncExternalStore / lazy / Suspense / createContext / forwardRef
       * 都支持，但**必须跑全量回归验证**，不能只看构建通过。 */
      react: 'preact/compat',
      'react-dom': 'preact/compat',
      'react-dom/client': 'preact/compat/client',
      'react/jsx-runtime': 'preact/jsx-runtime',
      'react/jsx-dev-runtime': 'preact/jsx-runtime',
    },
  },
  server: {
    port: 5183,
    strictPort: false,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
