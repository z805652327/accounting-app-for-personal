import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'url'
import { resolve, dirname } from 'path'
const __dirname = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  // BF-02 (P0): 必须用相对 base。
  // 产物由 Electron 通过 file:// 加载 dist/index.html；绝对路径 /assets/... 会被解析成
  // C:/assets/... → 404 → 主 JS 不执行 → Vue 不挂载 → splash 永久转圈。
  // base:'./' 同时兼容 Capacitor（http(s)://localhost 下 ./assets/ 解析为 /assets/）和静态托管子路径。
  base: './',
  plugins: [vue()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
      '@dcloudio/uni-app': resolve(__dirname, 'src/uni-shim.ts'),
    },
  },
  css: {
    preprocessorOptions: {
      scss: {
        additionalData: ``,

      },
    },
  },
})
