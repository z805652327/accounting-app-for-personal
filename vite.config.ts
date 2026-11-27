import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'
import { fileURLToPath } from 'url'
import { resolve, dirname } from 'path'
const __dirname = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  // BF-02 (P0): 必须用相对 base。
  // 产物由 Electron 通过 file:// 加载 dist/index.html；绝对路径 /assets/... 会被解析成
  // C:/assets/... → 404 → 主 JS 不执行 → Vue 不挂载 → splash 永久转圈。
  // base:'./' 同时兼容 Capacitor（http(s)://localhost 下 ./assets/ 解析为 /assets/）和静态托管子路径。
  base: './',
  plugins: [
    vue(),
    // REVIEW-D Top-2：Element Plus 按需引入。
    // 模板里照常写 <el-button>，编译期被替换成 `import { ElButton } from 'element-plus/es'`
    // + `import 'element-plus/es/components/button/style/css'`，只有真正用到的组件进包。
    // dirs: [] —— 只做 resolver，不自动注册 src/components 下的本地组件（它们本来都是显式 import）。
    // dts: false —— 不生成 components.d.ts（构建产物之外不落文件）。
    Components({
      dirs: [],
      dts: false,
      resolvers: [ElementPlusResolver({ importStyle: 'css' })],
    }),
  ],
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
