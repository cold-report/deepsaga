/* ============================================================================
 * 功能区：视图与交互 / sessionPromptState · 会话级系统提示词弹窗状态
 * 职责：会话页右上角系统提示词编辑器弹窗开关。
 * 分区：01 类型、契约与依赖
 * 关联：无内部依赖；被 components/session/SessionPromptDialog、SessionView 引用。
 * 导出：useSessionPromptDialog, openSessionPromptDialog, closeSessionPromptDialog
 * 边界：只持有弹窗开关；正文读写与隔离绑定由 services/settings 承担。
 * ========================================================================== */

import { create } from 'zustand'

/* ---- 01 类型、契约与依赖 ---- */
type SessionPromptDialogState = {
  open: boolean
  setOpen: (open: boolean) => void
}

export const useSessionPromptDialog = create<SessionPromptDialogState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}))

export const openSessionPromptDialog = () => useSessionPromptDialog.getState().setOpen(true)
export const closeSessionPromptDialog = () => useSessionPromptDialog.getState().setOpen(false)
