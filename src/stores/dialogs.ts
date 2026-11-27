import { reactive } from 'vue'

// ---------------------------------------------------------------------------
// ActionSheet
// ---------------------------------------------------------------------------

export interface ActionSheetOptions {
  itemList: string[]
  title?: string
}

export interface ActionSheetState {
  visible: boolean
  title: string
  items: string[]
  resolve: ((value: number) => void) | null
}

export const actionSheetState = reactive<ActionSheetState>({
  visible: false,
  title: '',
  items: [],
  resolve: null,
})

function settleActionSheet(index: number): void {
  const fn = actionSheetState.resolve
  actionSheetState.resolve = null
  actionSheetState.visible = false
  if (fn) fn(index)
}

export function showActionSheet(options: ActionSheetOptions): Promise<number> {
  return new Promise((resolve) => {
    // UI-14: 单例状态，新调用必须先结算旧的，否则旧的 await 永久挂起
    settleActionSheet(-1)
    actionSheetState.title = options.title || '请选择'
    actionSheetState.items = options.itemList
    actionSheetState.resolve = resolve
    actionSheetState.visible = true
  })
}

/** ActionSheet.vue 点某一项时调用 */
export function selectActionSheetItem(index: number): void {
  settleActionSheet(index)
}

/** ActionSheet.vue 点遮罩 / 取消时调用 */
export function dismissActionSheet(): void {
  settleActionSheet(-1)
}

// ---------------------------------------------------------------------------
// ModalDialog
// ---------------------------------------------------------------------------

export interface ModalOptions {
  title?: string
  content?: string
  confirmText?: string
  cancelText?: string
  /** UI-02: 显示输入框（uni.showModal 的 editable） */
  editable?: boolean
  /** UI-02: 输入框占位符 */
  placeholderText?: string
  /** UI-02: 输入框初始值 */
  defaultValue?: string
  /** 输入框类型，默认 'text'；传 'password' 可掩码 */
  inputType?: string
  /** 输入框最大长度 */
  maxlength?: number
}

/** UI-02: showModal 的返回值，必须带 content，调用方 export.vue 依赖它 */
export interface ModalResult {
  confirm: boolean
  cancel: boolean
  content: string
}

export interface ModalState {
  visible: boolean
  title: string
  content: string
  confirmText: string
  cancelText: string
  editable: boolean
  placeholderText: string
  defaultValue: string
  inputType: string
  maxlength: number
  /** 输入框当前值（双向绑定到 ModalDialog 的 input） */
  value: string
  resolve: ((result: ModalResult) => void) | null
}

export const modalState = reactive<ModalState>({
  visible: false,
  title: '',
  content: '',
  confirmText: '确定',
  cancelText: '取消',
  editable: false,
  placeholderText: '',
  defaultValue: '',
  inputType: 'text',
  maxlength: 140,
  value: '',
  resolve: null,
})

export function settleModal(result: ModalResult): void {
  const fn = modalState.resolve
  modalState.resolve = null
  modalState.visible = false
  if (fn) fn(result)
}

export function showModal(options: ModalOptions): Promise<ModalResult> {
  return new Promise((resolve) => {
    // UI-14: 先把上一次还挂着的调用结算掉（按「取消」处理并回传它自己的输入值），
    // 否则后一次调用直接覆盖 resolve → 前一个 await 永远不返回。
    settleModal({ confirm: false, cancel: true, content: modalState.value })
    modalState.title = options.title || ''
    modalState.content = options.content || ''
    modalState.confirmText = options.confirmText || '确定'
    modalState.cancelText = options.cancelText || '取消'
    modalState.editable = !!options.editable
    modalState.placeholderText = options.placeholderText || ''
    modalState.defaultValue = options.defaultValue ?? ''
    modalState.inputType = options.inputType || 'text'
    modalState.maxlength = options.maxlength ?? 140
    modalState.value = options.defaultValue ?? ''
    modalState.resolve = resolve
    modalState.visible = true
  })
}

/** ModalDialog 的输入框 → 状态 */
export function setModalValue(value: string): void {
  modalState.value = value
}

/** ModalDialog 点「确定」时调用；content 即用户输入（不可编辑时为 ''） */
export function confirmModal(): ModalResult {
  const result: ModalResult = {
    confirm: true,
    cancel: false,
    content: modalState.editable ? modalState.value : '',
  }
  settleModal(result)
  return result
}

/** ModalDialog 点「取消」/遮罩时调用 */
export function cancelModal(): ModalResult {
  const result: ModalResult = {
    confirm: false,
    cancel: true,
    content: modalState.editable ? modalState.value : '',
  }
  settleModal(result)
  return result
}
