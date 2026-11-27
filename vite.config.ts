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
    // 数组形式（对象形式不支持正则）。匹配顺序即优先级：先 sql.js，再具体包名，最后通配 '@'。
    // 注意 rollup alias 的字符串语义是「全等，或以 `find + '/'` 开头」，
    // 所以 '@' 不会吃掉 '@vue/*'、'@capacitor/*' 这些作用域包。
    alias: [
      // sql.js 的 exports 里有 "browser": "./dist/sql-wasm-browser.js" 条件。
      // 不钉死的话：① 两份 sql.js 运行时都会被打进包（实测 sqlite3_open ×2，约 45 KB 重复）；
      // ② 被 browser 条件选中的那份会 locateFile('sql-wasm-browser.wasm')，
      //    而 dist 里只有 sql-wasm.wasm → 静态服务器回落 index.html → 「假 200 + text/html」→
      //    WebAssembly.instantiateStreaming 报 MIME 错误。
      // 钉到默认构建（它请求的是 sql-wasm.wasm，文件就在 dist 根）即可同时消掉这两件事。
      { find: /^sql\.js$/, replacement: resolve(__dirname, 'node_modules/sql.js/dist/sql-wasm.js') },
      { find: '@dcloudio/uni-app', replacement: resolve(__dirname, 'src/uni-shim.ts') },
      { find: '@', replacement: resolve(__dirname, 'src') },
    ],
  },
  css: {
    preprocessorOptions: {
      scss: {
        additionalData: ``,

      },
    },
  },
})
