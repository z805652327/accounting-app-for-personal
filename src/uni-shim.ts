// Shim for @dcloudio/uni-app — provides browser-compatible API
import { onMounted, onUnmounted } from 'vue'
import router from '@/router'

// Lifecycle hooks: map uni-app names to Vue equivalents
export const onLaunch = (fn: () => void) => onMounted(() => fn())
export const onShow = (fn: () => void) => onMounted(() => fn())
export const onHide = (fn: () => void) => onUnmounted(() => fn())
export const onLoad = (fn: (opt?: any) => void) => onMounted(() => {
  const q: Record<string, string> = {}
  const search = window.location.hash.split('?')[1] || ''
  search.split('&').forEach(p => {
    const [k, v] = p.split('=')
    if (k) q[decodeURIComponent(k)] = decodeURIComponent(v || '')
  })
  fn(q)
})
export const onReady = (fn: () => void) => onMounted(() => fn())

// ---------------------------------------------------------------------------
// 选中的本地文件
//
// `chooseFile` / `chooseImage` 交回的是 `blob:` URL。老代码在 import.vue 里直接
// `fetch(blobUrl)` 读内容 —— 在 Electron 生产环境会被 CSP 的 connect-src 拦成
// `Failed to fetch`，于是「导入数据」点了没有任何反应（BF-12）。
//
// 这里把真正的 File 对象按 URL 登记下来，读内容时优先用 `file.text()`：
// 读内存里已有的 Blob 不经过网络栈，不受 connect-src 约束；登记不到才回落 fetch。
// ---------------------------------------------------------------------------
type PickedFile = { text: () => Promise<string> }
const pickedFiles = new Map<string, PickedFile>()

/** 登记一个选中的文件（导出给测试用；产品路径由 chooseFile/chooseImage 自动登记） */
export function registerPickedFile(url: string, file: PickedFile): void {
  pickedFiles.set(url, file)
}

/** 把 blob: URL 读成文本：优先返回内存里的原始 File，读不到才走 fetch */
export async function readPickedFileText(url: string): Promise<string> {
  const file = pickedFiles.get(url)
  if (file) {
    try {
      return await file.text()
    } catch {
      // 落回 fetch：某些环境里 Blob.text 不可用
    }
  }
  const resp = await fetch(url)
  return await resp.text()
}

// Uni API
const uni = {
  navigateTo({ url }: { url: string }) {
    router.push(url)
  },
  navigateBack() {
    router.back()
  },
  switchTab({ url }: { url: string }) {
    router.push(url)
  },
  showToast({ title, icon = 'none' as string, duration = 2000 }: { title: string; icon?: string; duration?: number }) {
    const el = document.createElement('div')
    el.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(28,25,21,0.88);color:#FCFAF7;padding:12px 24px;border-radius:8px;font-size:14px;z-index:99999;pointer-events:none;font-family:system-ui,sans-serif;white-space:nowrap'
    el.textContent = title
    document.body.appendChild(el)
    setTimeout(() => el.remove(), duration)
  },
  // UI-02: 必须透传 editable / placeholderText / defaultValue，并在 success 里回传 content。
  // 调用方（settings/export.vue）已经在读 `res.content === row.value`，这条契约不能少。
  async showModal(options: {
    title?: string
    content?: string
    confirmText?: string
    cancelText?: string
    editable?: boolean
    placeholderText?: string
    defaultValue?: string
    inputType?: string
    maxlength?: number
    success?: (res: { confirm: boolean; cancel: boolean; content: string }) => void
    fail?: (err: unknown) => void
    complete?: (res: { confirm: boolean; cancel: boolean; content: string }) => void
  }): Promise<{ confirm: boolean; cancel: boolean; content: string }> {
    const { showModal } = await import('@/stores/dialogs')
    try {
      const result = await showModal({
        title: options.title || '',
        content: options.content || '',
        confirmText: options.confirmText,
        cancelText: options.cancelText,
        editable: options.editable,
        placeholderText: options.placeholderText,
        defaultValue: options.defaultValue,
        inputType: options.inputType,
        maxlength: options.maxlength,
      })
      if (options.success) options.success(result)
      if (options.complete) options.complete(result)
      return result
    } catch (err) {
      if (options.fail) options.fail(err)
      throw err
    }
  },
  async showActionSheet({ itemList, success, title }: {
    itemList: string[]
    title?: string
    success?: (res: { tapIndex: number }) => void
  }): Promise<number> {
    const { showActionSheet } = await import('@/stores/dialogs')
    // UI-14: 取消/被新调用顶掉时统一回 -1
    const idx = await showActionSheet({ itemList, title })
    if (success) success({ tapIndex: idx })
    return idx
  },
  showLoading({ title = '加载中...' }: { title?: string } = {}) {
    const el = document.createElement('div')
    el.className = 'uni-loading-overlay'
    el.innerHTML = `<div style="background:rgba(28,25,21,0.88);color:#FCFAF7;padding:14px 24px;border-radius:8px;font-size:14px;display:flex;align-items:center;gap:8px"><span class="uni-loading-spin">◌</span>${title}</div>`
    el.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;z-index:99998;pointer-events:all'
    document.body.appendChild(el)
  },
  hideLoading() {
    const el = document.querySelector('.uni-loading-overlay')
    if (el) el.remove()
  },
  chooseImage({ count, success }: {
    count?: number
    success?: (res: { tempFilePaths: string[] }) => void
  }) {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.onchange = () => {
      const file = input.files?.[0]
      if (file && success) {
        const url = URL.createObjectURL(file)
        registerPickedFile(url, file)
        success({ tempFilePaths: [url] })
      }
    }
    input.click()
  },
  chooseFile({ accept, success }: {
    accept?: string
    success?: (res: { tempFilePaths: string[] }) => void
  }) {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept || '*/*'
    input.onchange = () => {
      const files: string[] = []
      for (let i = 0; i < (input.files?.length || 0); i++) {
        const file = input.files![i]
        if (file) {
          const url = URL.createObjectURL(file)
          registerPickedFile(url, file)
          files.push(url)
        }
      }
      if (success) success({ tempFilePaths: files })
    }
    input.click()
  },
  // Polyfills needed by uview-plus components
  upx2px(value: number): number {
    // rpx → px: on H5, 1rpx ≈ 0.5px at 750rpx design width
    return value / 2
  },
  rpx2px(value: number): number {
    return value / 2
  },
  hideKeyboard() {
    // No-op on web — blur active element
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
  },
  getSystemInfoSync() {
    return {
      platform: 'web',
      windowWidth: window.innerWidth,
      windowHeight: window.innerHeight,
      pixelRatio: window.devicePixelRatio || 1,
    }
  },
  // uview-plus $u namespace
  $u: {
    sleep(ms: number): Promise<void> {
      return new Promise(resolve => setTimeout(resolve, ms))
    },
    color: {
      mainColor: '#1C1915',
      contentColor: '#6B6560',
      tipsColor: '#9E9790',
      lightColor: '#c0bab2',
      borderColor: '#E0DBD3',
      bgColor: '#F2EFE9',
      primary: '#1C1915',
      success: '#2D7D7A',
      warning: '#E08900',
      error: '#C44536',
      info: '#6B6560',
    },
    config: {
      v: '1.0.0',
      version: '1.0.0',
    },
  },
}

export default uni
export { uni }
