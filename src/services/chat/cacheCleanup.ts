/* ============================================================================
 * 功能区：会话与角色核心 / cacheCleanup · 运行缓存清理
 * 职责：清理可随时丢弃的运行时缓存与诊断记录，不动任何持久化用户数据。
 * 分区：01 类型、常量与模块依赖；02 清理执行与结果汇总
 * 关联：依赖 services/chat/store、services/chat/cacheDiagnostics、app/diagnostics；
 *    被 components/settings/AndroidSettings 引用。
 * 导出：CacheCleanupReport、clearRuntimeCache
 * 边界：只清提示词采样、诊断日志、非当前会话的内存快照与错误标记；
 *    对话、记忆卡片、附件、设置、角色卡与 API Key 一律保留。
 * ========================================================================== */

import { clearSessionLog, SESSION_LOG_STORAGE_KEY } from '../../app/diagnostics.js'
import {
  clearPromptCacheSamples,
  readPromptCacheSamples,
} from './cacheDiagnostics.js'
import { useChatStore } from './store.js'

/* ---- 01 类型、常量与模块依赖 ---- */
/** 本次清理实际回收的项目数量，用于弹窗内向用户说明清掉了什么 */
export type CacheCleanupReport = {
  /** 提示词缓存采样条数 */
  cacheSamples: number
  /** 是否存在并清掉了上次会话诊断日志 */
  sessionLog: boolean
  /** 被丢弃的非当前会话内存快照数 */
  sessionSnapshots: number
  /** 被重置的会话加载错误标记数 */
  loadErrors: number
  /** 被重置的会话保存错误标记数 */
  saveErrors: number
}

/* ---- 02 清理执行与结果汇总 ---- */
/**
 * 清理运行时缓存：
 * 1. 提示词缓存采样（持久化在 localStorage，纯诊断用途）；
 * 2. 上次会话的崩溃/卡顿诊断日志；
 * 3. 内存里的会话快照与加载/保存错误标记。
 *
 * 当前正在打开的会话快照保留在内存中，避免丢掉尚未落盘的消息；其余会话下次
 * 打开时会从 IndexedDB 重新读取。IndexedDB 中的对话、记忆、附件与 localStorage
 * 中的设置项完全不触碰。
 */
export const clearRuntimeCache = (): CacheCleanupReport => {
  const cacheSamples = readPromptCacheSamples().length
  clearPromptCacheSamples()

  const sessionLog = localStorage.getItem(SESSION_LOG_STORAGE_KEY) !== null
  clearSessionLog()

  const { sessionCache, sessionLoadErrors, sessionSaveErrors, activeId } =
    useChatStore.getState()
  const sessionSnapshots = activeId
    ? Object.keys(sessionCache).filter((id) => id !== activeId).length
    : Object.keys(sessionCache).length
  const loadErrors = Object.keys(sessionLoadErrors).length
  const saveErrors = Object.keys(sessionSaveErrors).length

  const retainedSnapshot =
    activeId && Object.hasOwn(sessionCache, activeId)
      ? { [activeId]: sessionCache[activeId] }
      : {}
  useChatStore.setState({
    sessionCache: retainedSnapshot,
    sessionLoadErrors: {},
    sessionSaveErrors: {},
  })

  return { cacheSamples, sessionLog, sessionSnapshots, loadErrors, saveErrors }
}
