/* ============================================================================
 * 功能区：会话与角色核心 / branches · 消息分支
 * 职责：消息分支：版本构建、可见消息、追加、切换与可达节点；只处理分支图，不渲染消息。
 * 分区：01 类型、契约与依赖；
 *    02 核心实现：selectVersion、getReachableMessageIds、activateBranch；03 对外入口与收尾
 * 关联：依赖 services/chat/types；
 *    被 scripts/test-content-search、scripts/test-history-merge、components/memory/MemoryPanel、components/messages/BranchSwitcher 等 13 个模块 引用。
 * 导出：normalizeSession、getVisibleMessages、MessageVersions、buildMessageVersions、appendBranch、selectVersion、getReachableMessageIds、activateBranch
 * 边界：只处理聊天领域的数据、状态转换与提示词装配；不直接渲染视图，不发起职责外的网络请求。
 * ========================================================================== */

import type {
  AssistantMessage,
  FileAttachment,
  Message,
  Session,
  UserMessage,
} from './types.js'
import type { ChatModel, MessageUsage, StopDetails, StopReason } from '../api/types.js'
import type { UploadedImage } from '../imageUpload.js'

/* ---- 01 类型、契约与依赖 ---- */
/** 最近一次算出的可见路径：会话对象变化时重新计算，单条正文更新时只替换路径中对应的一端。 */
let pathCache: { session: Session; path: Message[] } | null = null

const VALID_REPLY_STATUS = new Set<AssistantMessage['status']>([
  'pending',
  'streaming',
  'done',
  'stopped',
  'error',
])

/** 附件元数据兜底：缺 id 直接丢弃，其余字段按类型回退，保证下游不读到 null 形状。 */
const sanitizeFile = (raw: unknown): FileAttachment | null => {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const file = raw as Record<string, unknown>
  if (typeof file.id !== 'string' || file.id.length === 0) {
    return null
  }
  const sanitized: FileAttachment = {
    id: file.id,
    serverId: typeof file.serverId === 'string' ? file.serverId : null,
    name: typeof file.name === 'string' && file.name ? file.name : '附件',
    size: typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0,
    isImage: Boolean(file.isImage),
    mimeType: typeof file.mimeType === 'string' ? file.mimeType : '',
  }
  if (file.serverImage && typeof file.serverImage === 'object') {
    sanitized.serverImage = file.serverImage as UploadedImage
  }
  return sanitized
}

/** 单条消息兜底：丢弃缺 id / 角色非法的条目，把缺失的数组、字符串、状态补成合法形状。 */
const sanitizeMessage = (raw: unknown): Message | null => {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const message = raw as Record<string, unknown>
  if (typeof message.id !== 'string' || message.id.length === 0) {
    return null
  }
  const role: Message['role'] | null =
    message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : null
  if (!role) {
    return null
  }
  const createdAt =
    typeof message.createdAt === 'number' && Number.isFinite(message.createdAt)
      ? message.createdAt
      : 0
  if (role === 'user') {
    const files = Array.isArray(message.files)
      ? message.files.map(sanitizeFile).filter((file): file is FileAttachment => file !== null)
      : []
    const user: UserMessage = {
      ...message,
      id: message.id,
      role: 'user',
      createdAt,
      content: typeof message.content === 'string' ? message.content : '',
      files,
    }
    if (Array.isArray(message.memories)) {
      user.memories = message.memories
    }
    return user
  }
  const blocks = Array.isArray(message.blocks)
    ? message.blocks.filter((block) => block && typeof block === 'object')
    : []
  const status = VALID_REPLY_STATUS.has(message.status as AssistantMessage['status'])
    ? (message.status as AssistantMessage['status'])
    : 'done'
  const assistant: AssistantMessage = {
    ...message,
    id: message.id,
    role: 'assistant',
    createdAt,
    model: typeof message.model === 'string' ? (message.model as ChatModel) : null,
    status,
    blocks,
  }
  if (typeof message.thinking === 'boolean') {
    assistant.thinking = message.thinking
  }
  if (typeof message.search === 'boolean') {
    assistant.search = message.search
  }
  if (typeof message.latestReminder === 'string') {
    assistant.latestReminder = message.latestReminder
  }
  if (message.stopReason != null) {
    assistant.stopReason = message.stopReason as StopReason
  }
  if (message.stopDetails != null) {
    assistant.stopDetails = message.stopDetails as StopDetails
  }
  if (message.error != null) {
    assistant.error = message.error as AssistantMessage['error']
  }
  if (message.usage != null) {
    assistant.usage = message.usage as MessageUsage
  }
  if (Array.isArray(message.usageHistory)) {
    assistant.usageHistory = message.usageHistory
  }
  if (Array.isArray(message.memories)) {
    assistant.memories = message.memories
  }
  return assistant
}

/**
 * 将会话消息规范化为可装配的形状：清洗非法条目、去重、补齐缺失字段，
 * 并修复断裂的分支链接。导入归档或旧库记录字段缺失时，先在这里降级，
 * 避免一条坏消息让整段历史在打开 / 发送时抛错。
 */
export const normalizeSession = (session: Session): Session => {
  const rawMessages = Array.isArray(session.messages) ? session.messages : []
  const seen = new Set<string>()
  const messages: Message[] = []
  for (const raw of rawMessages) {
    const message = sanitizeMessage(raw)
    if (!message || seen.has(message.id)) {
      continue
    }
    seen.add(message.id)
    messages.push(message)
  }
  const byId = new Map(messages.map((message) => [message.id, message]))
  const legacyLinear = session.rootMessageId === undefined
  messages.forEach((message, index) => {
    const previous = messages[index - 1]
    const next = messages[index + 1]
    if (legacyLinear) {
      // 旧版线性记录没有分支链接：按列表顺序重建父子链。
      message.parentId = previous?.id ?? null
      message.selectedChildId = next?.id ?? undefined
      return
    }
    // 已是分支结构：只丢弃指向已不存在节点的链接，不按数组顺序臆造分叉关系。
    message.parentId =
      typeof message.parentId === 'string' && byId.has(message.parentId)
        ? message.parentId
        : message.parentId === null
          ? null
          : previous?.id ?? null
    message.selectedChildId =
      typeof message.selectedChildId === 'string' && byId.has(message.selectedChildId)
        ? message.selectedChildId
        : undefined
  })
  const rootMessageId =
    typeof session.rootMessageId === 'string' && byId.has(session.rootMessageId)
      ? session.rootMessageId
      : (messages[0]?.id ?? null)
  return { ...session, messages, rootMessageId }
}

/** 展示内容与请求上下文共用当前选中的分支路径。 */
export const getVisibleMessages = (session: Session): Message[] => {
  if (session.rootMessageId === undefined) {
    return session.messages
  }
  const cached = pathCache
  if (cached?.session === session) {
    return cached.path
  }
  // 流式输出每帧只替换最后一条消息：复用上一帧的路径，避免整段历史重建 Map。
  const previous = cached?.session
  if (
    previous &&
    previous.rootMessageId === session.rootMessageId &&
    previous.messages.length === session.messages.length
  ) {
    let changedIndex = -1
    let changedCount = 0
    for (let index = 0; index < session.messages.length; index++) {
      if (previous.messages[index] !== session.messages[index]) {
        changedIndex = index
        changedCount++
        if (changedCount > 1) {
          break
        }
      }
    }
    if (changedCount === 1 && changedIndex >= 0) {
      const before = previous.messages[changedIndex]
      const after = session.messages[changedIndex]
      const pathIndex = cached.path.findIndex((message) => message.id === before.id)
      if (
        pathIndex >= 0 &&
        before.parentId === after.parentId &&
        before.selectedChildId === after.selectedChildId
      ) {
        const path = cached.path.slice()
        path[pathIndex] = after
        pathCache = { session, path }
        return path
      }
      if (pathIndex < 0) {
        // 改动落在旁支：当前可见路径不受影响，原样复用。
        pathCache = { session, path: cached.path }
        return cached.path
      }
    }
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const path: Message[] = []
  let id = session.rootMessageId
  while (id) {
    const message = byId.get(id)
    if (!message) {
      break
    }
    path.push(message)
    byId.delete(id)
    id = message.selectedChildId ?? null
  }
  pathCache = { session, path }
  return path
}

/**
 * 判断两次消息数组是否只改了正文（没有增删、没有换父/换分支）。
 * 流式输出每帧只替换最后一条内容，此时版本表无需重建。
 */
export const isContentOnlyChange = (previous: Message[], next: Message[]): boolean => {
  if (previous.length !== next.length) {
    return false
  }
  let changed = -1
  for (let index = 0; index < next.length; index++) {
    if (previous[index] !== next[index]) {
      if (changed >= 0) {
        return false
      }
      changed = index
    }
  }
  if (changed < 0) {
    return true
  }
  const before = previous[changed]
  const after = next[changed]
  return before.parentId === after.parentId && before.selectedChildId === after.selectedChildId
}

export type MessageVersions = { ids: string[]; index: number }

/** 一次遍历收集兄弟版本；版本列表未变化时复用旧对象与索引，避免流式正文更新重绘历史消息。 */
export const buildMessageVersions = (
  session: Session,
  previous: ReadonlyMap<string, MessageVersions>
): ReadonlyMap<string, MessageVersions> => {
  const groups = new Map<string | null | undefined, string[]>()
  for (const message of session.messages) {
    const key = session.rootMessageId === undefined ? message.id : message.parentId
    const ids = groups.get(key)
    if (ids) {
      ids.push(message.id)
    } else {
      groups.set(key, [message.id])
    }
  }

  const versions = new Map<string, MessageVersions>()
  let unchanged = previous.size === session.messages.length
  for (const ids of groups.values()) {
    const cachedIds = previous.get(ids[0])?.ids
    const stableIds =
      cachedIds?.length === ids.length && ids.every((id, index) => id === cachedIds[index])
        ? cachedIds
        : ids
    ids.forEach((id, index) => {
      const cached = previous.get(id)
      const version =
        cached?.ids === stableIds && cached.index === index ? cached : { ids: stableIds, index }
      versions.set(id, version)
      if (version !== cached) {
        unchanged = false
      }
    })
  }
  return unchanged ? previous : versions
}

/** 新消息挂在指定父节点下，并选择新分支；原节点与其后续对话保持不变。 */
export const appendBranch = (
  original: Session,
  parentId: string | null,
  messages: Message[]
): Session => {
  const session = normalizeSession(original)
  const first = messages[0]
  if (!first) {
    return session
  }
  return {
    ...session,
    rootMessageId: parentId === null ? first.id : session.rootMessageId,
    messages: [
      ...session.messages.map((message) =>
        message.id === parentId ? { ...message, selectedChildId: first.id } : message
      ),
      ...messages.map((message, index) => ({
        ...message,
        parentId: messages[index - 1]?.id ?? parentId,
        selectedChildId: messages[index + 1]?.id,
      })),
    ],
  }
}

/* ---- 02 核心实现：selectVersion、getReachableMessageIds、activateBranch ---- */
/** 仅允许切换当前路径上某一节点的兄弟版本，恢复该版本已选中的后续分支。 */
export const selectVersion = (original: Session, messageId: string): Session => {
  const session = normalizeSession(original)
  const message = session.messages.find((item) => item.id === messageId)
  if (!message || !getVisibleMessages(session).some((item) => item.parentId === message.parentId)) {
    return original
  }
  return {
    ...session,
    rootMessageId: message.parentId === null ? message.id : session.rootMessageId,
    messages: session.messages.map((item) =>
      item.id === message.parentId ? { ...item, selectedChildId: message.id } : item
    ),
  }
}

/** 收集所有能沿 parentId 回到有效根节点的消息 ID，过滤孤立或成环的损坏节点。 */
export const getReachableMessageIds = (original: Session): Set<string> => {
  const session = normalizeSession(original)
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const memo = new Map<string, boolean>()
  const reachable = new Set<string>()

  const isReachable = (id: string): boolean => {
    const cached = memo.get(id)
    if (cached !== undefined) {
      return cached
    }
    const chain: string[] = []
    const visiting = new Set<string>()
    let currentId: string | null | undefined = id
    let valid = false

    while (currentId) {
      const known = memo.get(currentId)
      if (known !== undefined) {
        valid = known
        break
      }
      if (visiting.has(currentId)) {
        valid = false
        break
      }
      const message = byId.get(currentId)
      if (!message) {
        valid = false
        break
      }
      visiting.add(currentId)
      chain.push(currentId)
      if (message.parentId === null) {
        valid = true
        break
      }
      currentId = message.parentId
    }

    for (const itemId of chain) {
      memo.set(itemId, valid)
    }
    return valid
  }

  for (const message of session.messages) {
    if (isReachable(message.id)) {
      reachable.add(message.id)
    }
  }
  return reachable
}

/* ---- 03 对外入口与收尾 ---- */
/**
 * 激活通往目标消息（含非当前分支深层节点）的整条祖先路径，同时保留该节点下已选中的后续子分支。
 * 若目标消息已在当前可见路径上或无法从根到达，原样返回。
 */
export const activateBranch = (original: Session, messageId: string): Session => {
  const session = normalizeSession(original)
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const target = byId.get(messageId)
  if (!target) {
    return original
  }

  const desiredChild = new Map<string, string>()
  const visited = new Set<string>([target.id])
  let current = target
  while (current.parentId !== null) {
    const parentId = current.parentId
    if (!parentId || visited.has(parentId)) {
      return original
    }
    const parent = byId.get(parentId)
    if (!parent) {
      return original
    }
    visited.add(parent.id)
    desiredChild.set(parent.id, current.id)
    current = parent
  }

  const rootId = current.id
  let changed = session.rootMessageId !== rootId
  if (!changed) {
    for (const [parentId, childId] of desiredChild) {
      if (byId.get(parentId)?.selectedChildId !== childId) {
        changed = true
        break
      }
    }
  }
  if (!changed) {
    return original
  }

  return {
    ...session,
    rootMessageId: rootId,
    messages: session.messages.map((message) => {
      const nextChild = desiredChild.get(message.id)
      return nextChild !== undefined && message.selectedChildId !== nextChild
        ? { ...message, selectedChildId: nextChild }
        : message
    }),
  }
}

/* ============================================================================
 * 功能区：会话与角色核心 / branches 结束
 * ========================================================================== */
