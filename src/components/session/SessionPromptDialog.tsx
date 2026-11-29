/* ============================================================================
 * 功能区：视图与交互 / SessionPromptDialog · 会话级系统提示词弹窗
 * 职责：会话页右上角打开的系统提示词编辑器；保存后自动进入隔离区，留空回到全局。
 * 分区：01 实现：SessionPromptDialog
 * 关联：依赖 services/settings（快照读写与隔离绑定）、sessionPromptState、base/toastState；
 *    被 components/session/SessionView 引用。
 * 导出：SessionPromptDialog
 * 边界：只做草稿编辑与保存出口；隔离判定、提示词装配由 services 与聊天链路承担。
 * ========================================================================== */

import { useEffect, useState } from 'react'
import { useSettings } from '../../services/settings.js'
import {
  getSessionSystemPrompt,
  setSessionSystemPrompt,
} from '../../services/settings.js'
import { showToast } from '../base/toastState.js'
import { closeSessionPromptDialog, useSessionPromptDialog } from './sessionPromptState.js'
import styles from './SessionPromptDialog.module.css'

/* ---- 01 实现：SessionPromptDialog ---- */
export const SessionPromptDialog = ({ sessionId }: { sessionId: string | null }) => {
  const open = useSessionPromptDialog((state) => state.open)
  const locale = useSettings((state) => state.locale)
  const promptLocks = useSettings((state) => state.promptLocks)
  const tr = (chinese: string, english: string) => (locale === 'zh-CN' ? chinese : english)
  const [draft, setDraft] = useState('')

  // 每次打开时按当前会话已保存的快照回填；未保存过则为空（表示跟随全局）。
  useEffect(() => {
    if (open && sessionId) {
      setDraft(getSessionSystemPrompt(sessionId))
    }
  }, [open, sessionId])

  if (!open || !sessionId) {
    return null
  }

  const lock = promptLocks[sessionId]
  const isolated =
    lock?.source === 'system' && lock.enabled !== false && lock.text.trim().length > 0

  const save = () => {
    const trimmed = draft.trim()
    setSessionSystemPrompt(sessionId, draft)
    closeSessionPromptDialog()
    showToast(
      trimmed
        ? tr('本对话已进入隔离区，下一轮按新提示词生效', 'This chat is isolated; the new prompt applies next reply')
        : tr('已清空会话提示词，回到全局提示词', 'Session prompt cleared; back to the global prompt')
    )
  }

  return (
    <div
      className={styles.overlay}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closeSessionPromptDialog()
        }
      }}
    >
      <section
        className={styles.section}
        role="dialog"
        aria-modal="true"
        aria-label={tr('本对话系统提示词', 'System prompt for this chat')}
      >
        <header className={styles.header}>
          {tr('本对话系统提示词', 'System prompt for this chat')}
          <span className={styles.status} data-active={isolated ? 'true' : undefined}>
            {isolated
              ? tr('会话级提示词生效中', 'Session prompt active')
              : tr('跟随全局提示词', 'Following global prompt')}
          </span>
        </header>
        <div className={styles.body}>
          <p className={styles.hint}>
            {tr(
              '填入内容后本对话自动进入隔离区，下一轮直接按这段提示词生效；留空则保持全局链路。不想让本对话隔离时，可在设置 → 隔离区取消勾选，已保存的正文不会被移除。',
              'Filling text isolates this chat automatically; it applies next reply. Leave empty to follow the global prompt. To exit isolation, uncheck this chat in settings; the saved text is kept.'
            )}
          </p>
          <textarea
            className={styles.textarea}
            rows={9}
            value={draft}
            placeholder={tr(
              '留空保持全局；填写后只作用于本对话',
              'Leave empty to keep global; text applies to this chat only'
            )}
            aria-label={tr('系统提示词', 'System prompt')}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.cancel} onClick={closeSessionPromptDialog}>
            {tr('取消', 'Cancel')}
          </button>
          <button type="button" className={styles.apply} onClick={save}>
            {tr('保存', 'Save')}
          </button>
        </div>
      </section>
    </div>
  )
}
