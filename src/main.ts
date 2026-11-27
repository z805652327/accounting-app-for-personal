import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import { uni } from './uni-shim'
import PickerWrapper from './components/PickerWrapper.vue'
import './uni.scss'
// REVIEW-D Top-2：Element Plus 按需引入。
// 组件样式由 vite.config.ts 里的 unplugin-vue-components + ElementPlusResolver 逐个注入；
// base.css 提供 CSS 变量默认值（--el-border-radius-base / --el-font-size-base 等）与基础重置，
// 项目的主题色覆盖在 app-theme.css 里（--el-color-primary 等），两者叠加后主题不变。
import 'element-plus/theme-chalk/base.css'
import './app-theme.css'

;(window as any).uni = uni

const passthru = (tag: string) => ({
  render(this: any) { return h(tag, this.$attrs, this.$slots?.default?.()) },
})

const app = createApp(App)
app.component('view', passthru('div'))
app.component('text', passthru('span'))
app.component('scroll-view', passthru('div'))
app.component('picker', PickerWrapper)
app.component('image', { props: ['src', 'mode'], render(this: any) { return h('img', { src: this.src }) } })
app.use(createPinia())
app.use(router)
// 注意：不再 app.use(ElementPlus)。
// el-* 组件由 unplugin-vue-components 在编译期按需解析并局部注册（模板里照常写 <el-button>）。
app.mount('#app')
