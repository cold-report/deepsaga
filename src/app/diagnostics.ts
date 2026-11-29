/* ============================================================================
 * 功能区：应用外壳 / diagnostics · 运行诊断
 * 职责：运行诊断：记录渲染、网络、生命周期与异常事件。
 * 分区：01 类型、常量与模块依赖；02 诊断安装与存储读取；03 本机能力探测；04 桥接与报告汇总；05 报告落盘
 * 关联：依赖 app/android、services/chat/cacheDiagnostics、services/chat/db、services/chat/roleplay 等 6 个模块；
 *    被 app/App、components/settings/AndroidSettings 引用。
 * 导出：installDiagnostics、DiagnosticFinding、DiagnosticFact、collectDiagnosticReport、saveDiagnosticReport
 * 边界：只采集与落盘诊断事实；不修改聊天数据，不上报网络。
 * ========================================================================== */

import { android, saveAndroidHistory } from './android.js'
import { useChatStore } from '../services/chat/store.js'
import { useSettings } from '../services/settings.js'
import { getUnreadableRecordCount } from '../services/chat/db.js'
import {
  auditSystemText,
  diagnosePromptCache,
  readPromptCacheSamples,
  readPromptCacheStatus,
} from '../services/chat/cacheDiagnostics.js'
import { normalizeSourceUrl } from '../services/chat/roleplay.js'

/* ---- 01 类型、常量与模块依赖 ---- */
/** 上次会话的崩溃/卡顿诊断记录键；属于可清理的运行诊断，不是用户数据 */
export const SESSION_LOG_STORAGE_KEY = 'replica:last-session-log'

/** 最近错误只留摘要，避免诊断包变大；不记录任何消息正文或 API Key */
type DiagnosticError = { at: string; source: string; message: string }

const errors: DiagnosticError[] = []
let installed = false

const pushError = (source: string, message: string) => {
  errors.push({ at: new Date().toISOString(), source, message: message.slice(0, 300) })
  if (errors.length > 20) {
    errors.shift()
  }
}

/** 在 App 挂载时调用一次；重复调用不会重复注册 */
type InteractionRecord = { at: string; action: string; target: string; gapMs: number }
type StallRecord = { at: string; ms: number; during: string }

const interactions: InteractionRecord[] = []
const stalls: StallRecord[] = []
let lastActionAt = performance.now()
let lastFrameAt = performance.now()
let persistTimer = 0
/** 设备统计会递归扫目录，只能手动诊断或低频缓存读取，绝不能挂在卡顿热路径上 */
const DEVICE_STATS_TTL_MS = 10 * 60 * 1000
let deviceStatsCache: Record<string, unknown> | null = null
let deviceStatsCachedAt = 0
let deviceStatsReading = false

const readDeviceStats = (force = false): Record<string, unknown> | null => {
  if (!force) {
    return deviceStatsCache && Date.now() - deviceStatsCachedAt <= DEVICE_STATS_TTL_MS
      ? deviceStatsCache
      : null
  }
  if (deviceStatsReading) {
    return deviceStatsCache
  }
  const bridge = (window as Window & { DeepSeekAndroid?: { deviceStats?: () => string } })
    .DeepSeekAndroid
  if (typeof bridge?.deviceStats !== 'function') {
    return null
  }
  deviceStatsReading = true
  try {
    const parsed = JSON.parse(bridge.deviceStats()) as Record<string, unknown>
    deviceStatsCache = parsed
    deviceStatsCachedAt = Date.now()
    return parsed
  } catch {
    return deviceStatsCache
  } finally {
    deviceStatsReading = false
  }
}

/** 把按钮上的可读文案压成一行，日志里能看出点的是哪个功能 */
const describeTarget = (target: EventTarget | null): string => {
  const element = target instanceof Element ? target : null
  if (!element) {
    return '未知目标'
  }
  // 只认可交互控件，正文区域只记标签名，避免把聊天内容写进日志
  const control = element.closest(
    'button, a, [role="menuitem"], [role="button"], [role="switch"], input, textarea'
  ) as HTMLElement | null
  if (!control) {
    return element.tagName.toLowerCase()
  }
  const label = control.getAttribute('aria-label')
  if (label) {
    return label.slice(0, 40)
  }
  const text = (control.textContent ?? '').replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, 40) : control.tagName.toLowerCase()
}

/** 每 30 秒或每 8 次操作落一次盘，强退时最多丢最近几秒 */
const persistSessionLog = (cleanExit = false) => {
  try {
    localStorage.setItem(
      SESSION_LOG_STORAGE_KEY,
      JSON.stringify({
        at: new Date().toISOString(),
        cleanExit,
        device: readDeviceStats(false),
        interactions: interactions.slice(-40),
        stalls: stalls.slice(-20),
        errors: errors.slice(-10),
      })
    )
  } catch {
    // 配额不足时停止本次诊断落盘并保留内存快照，聊天主流程继续。
  }
}

/** 清掉落盘的上次会话诊断记录；内存中的诊断事件不影响聊天主流程，下次落盘会重建。 */
export const clearSessionLog = (): void => {
  try {
    localStorage.removeItem(SESSION_LOG_STORAGE_KEY)
  } catch {
    // 存储不可写时跳过，诊断记录本身保留。
  }
}

const schedulePersist = () => {
  if (persistTimer) {
    return
  }
  persistTimer = window.setTimeout(() => {
    persistTimer = 0
    persistSessionLog()
  }, 3000)
}

let tapTimes: number[] = []

const recordInteraction = (action: string, target: EventTarget | null) => {
  if (action === 'tap') {
    const now = performance.now()
    tapTimes = tapTimes.filter((time) => now - time < 1500)
    tapTimes.push(now)
    if (tapTimes.length >= 8) {
      stalls.push({
        at: new Date().toISOString(),
        ms: Math.round(now - tapTimes[0]),
        during: `1.5 秒内连点 ${tapTimes.length} 次：${describeTarget(target)}`,
      })
      if (stalls.length > 20) {
        stalls.shift()
      }
      schedulePersist()
      tapTimes = []
    }
  }
  const now = performance.now()
  const gapMs = Math.round(now - lastActionAt)
  lastActionAt = now
  interactions.push({
    at: new Date().toISOString(),
    action,
    target: describeTarget(target),
    gapMs,
  })
  if (interactions.length > 40) {
    interactions.shift()
  }
  schedulePersist()
}

const recordStall = (ms: number, during: string) => {
  stalls.push({ at: new Date().toISOString(), ms: Math.round(ms), during })
  if (stalls.length > 20) {
    stalls.shift()
  }
  // 卡顿时只排队写一条轻量快照；绝不在这里同步调用 deviceStats，否则会形成“卡顿→扫描→更卡”的循环。
  schedulePersist()
}

/** 主线程卡顿看门狗：两帧间隔超过 200ms 就记一次，能看出卡在哪个界面 */
const watchFrames = (now: number) => {
  if (document.visibilityState === 'visible') {
    const gap = now - lastFrameAt
    // 超过 8 秒的空档基本是切到后台、系统文件面板或锁屏，rAF 本来就停了，
    // 不能当成应用无响应，否则会把在系统界面停留的时间算成卡死。
    if (gap > 200 && gap < 8000) {
      const last = interactions.at(-1)?.target ?? describeTarget(document.activeElement)
      recordStall(gap, gap > 1000 ? `无响应 ${Math.round(gap)}ms，最后操作：${last}` : last)
    }
  }
  lastFrameAt = now
  window.requestAnimationFrame(watchFrames)
}

/* ---- 02 诊断安装与存储读取 ---- */
/** 在 App 挂载时调用一次；重复调用不会重复注册 */
export const installDiagnostics = () => {
  if (installed) {
    return
  }
  installed = true
  // 错误采集在 Web 浏览器与 Android 壳都保留：只记录摘要，不启动高频采样。
  window.addEventListener('error', (event) => {
    pushError('error', event.message || String(event.error ?? 'unknown'))
    if (android) {
      schedulePersist()
    }
  })
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason
    pushError('promise', reason instanceof Error ? reason.message : String(reason))
    if (android) {
      schedulePersist()
    }
  })
  // 渲染异常：WebGL 上下文丢失会让画面停住但点击可能还在响应
  window.addEventListener(
    'webglcontextlost',
    (event) => {
      pushError('render', `WebGL 上下文丢失：${describeTarget(event.target)}`)
      if (android) {
        recordStall(0, '渲染上下文丢失')
      }
    },
    true
  )

  // 以下高频交互采样、帧看门狗、长任务观察者与周期落盘只在 Android 壳启用。
  // 桌面浏览器自带 DevTools 性能面板，常驻 rAF / longtask 回调只会增加主线程负担，
  // 网页端因此跳过这部分诊断循环，错误摘要仍保留在内存中供主动诊断读取。
  if (!android) {
    return
  }

  // 任何点击都留一条，包含功能和两次操作之间的间隔
  window.addEventListener('pointerdown', (event) => recordInteraction('tap', event.target), {
    capture: true,
    passive: true,
  })
  // 返回键、抽屉、弹窗这类不一定有 pointerdown 的入口也记
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Back' || event.key === 'Escape') {
      recordInteraction(`key:${event.key}`, event.target)
    }
  })
  // 启动即开始记录，先判断上次是否非正常退出
  recordInteraction('boot', document.body)
  try {
    const previous = JSON.parse(localStorage.getItem(SESSION_LOG_STORAGE_KEY) ?? 'null') as {
      cleanExit?: boolean
      stalls?: Array<{ ms: number }>
      at?: string
    } | null
    if (previous && previous.cleanExit === false) {
      pushError(
        'crash',
        `上次运行未正常退出（${previous.at ?? '时间未知'}，记录到 ${
          previous.stalls?.length ?? 0
        } 次停顿），已保留上次快照供诊断`
      )
    }
  } catch {
    // 旧格式快照字段不完整时不执行恢复，避免用半截状态覆盖本次启动。
  }

  // 长任务：超过 50ms 的脚本占用单独记，和帧间隔互为补充
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration >= 50 && entry.duration < 10_000) {
          recordStall(entry.duration, '长任务')
        }
      }
    })
    observer.observe({ entryTypes: ['longtask'] })
  } catch {
    // 内核不支持 longtask 就只靠帧看门狗
  }

  window.requestAnimationFrame(watchFrames)
  window.setInterval(persistSessionLog, 30_000)
  window.addEventListener('pagehide', () => persistSessionLog(true))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      persistSessionLog()
    } else {
      lastFrameAt = performance.now()
    }
  })
}

/** 读本机留存的启动/渲染错误摘要；读不到就返回 null，不影响诊断生成 */
const readStoredJson = (key: string): unknown => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 主动诊断：每项都真跑一遍，只写实际结果，跑不动的写「未执行：原因」 */
/* ------------------------------------------------------------------ */

export type DiagnosticFinding = { level: 'problem' | 'warning'; area: string; detail: string }
export type DiagnosticFact = { area: string; detail: string }

const JSON_KEYS = [
  ['replica:character-cards', '角色卡'],
  ['replica:worldbook', '世界书'],
  ['replica:session-folders', '会话分组'],
  ['replica:session-folder-map', '分组归属'],
  ['replica:session-archived', '归档列表'],
  ['replica:pinned-sessions', '置顶会话'],
] as const

const probeIndexedDb = (): Promise<{ ok: boolean; detail: string }> =>
  new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve({ ok: false, detail: '当前环境没有 indexedDB' })
      return
    }
    let settled = false
    const finish = (ok: boolean, detail: string) => {
      if (!settled) {
        settled = true
        resolve({ ok, detail })
      }
    }
    try {
      const request = indexedDB.open('chat-demo')
      request.onsuccess = () => {
        const db = request.result
        const names = Array.from(db.objectStoreNames)
        db.close()
        finish(true, `可打开，${names.length} 个表：${names.join('、') || '空'}`)
      }
      request.onerror = () =>
        finish(
          false,
          `打开失败：${request.error?.name ?? '未知错误'} ${request.error?.message ?? ''}`
        )
      request.onblocked = () => finish(false, '被其它标签页占用，打开被阻塞')
      window.setTimeout(() => finish(false, '4 秒内没有打开，可能被阻塞'), 4000)
    } catch (error) {
      finish(false, error instanceof Error ? `${error.name}: ${error.message}` : String(error))
    }
  })

/* ---- 03 本机能力探测 ---- */
const probeLocalStorage = (): { ok: boolean; detail: string } => {
  try {
    const key = 'replica:diag-probe'
    localStorage.setItem(key, '1')
    const read = localStorage.getItem(key)
    localStorage.removeItem(key)
    return { ok: read === '1', detail: read === '1' ? '读写正常' : '写入后读不回' }
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    }
  }
}

const probeAudioContext = (): { ok: boolean; detail: string } => {
  const Ctor = window.AudioContext
  if (!Ctor) {
    return { ok: false, detail: '当前环境没有 AudioContext' }
  }
  try {
    const ctx = new Ctor()
    const rate = ctx.sampleRate
    void ctx.close?.()
    return { ok: true, detail: `可创建，采样率 ${rate} Hz，状态 ${ctx.state}` }
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    }
  }
}

/** 原生麦克风自检：真开一次 AudioRecord。返回解析后的对象或 null */
const probeNativeMic = (): Record<string, unknown> | null => {
  const bridge = (window as Window & { DeepSeekAndroid?: { probeMicrophone?: () => string } })
    .DeepSeekAndroid
  if (typeof bridge?.probeMicrophone !== 'function') {
    return null
  }
  try {
    const raw = bridge.probeMicrophone()
    return JSON.parse(raw) as Record<string, unknown>
  } catch (error) {
    return {
      ok: false,
      stage: 'bridge',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 诊断附件：主线程是否被长任务堵住、帧间隔是否异常、页面是否横向溢出或弹层未释放。
 * 这些检查只读 DOM 与 performance 条目，不改页面状态，也不记录聊天正文。
 */
const probeEventLoop = (): Promise<{ lagMs: number; supported: boolean }> =>
  new Promise((resolve) => {
    const started = performance.now()
    setTimeout(() => resolve({ lagMs: performance.now() - started - 40, supported: true }), 40)
  })

const probeFrames = (): Promise<{ frames: number; averageGap: number; maxGap: number } | null> => {
  if (document.visibilityState === 'hidden' || typeof requestAnimationFrame !== 'function') {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    const gaps: number[] = []
    let last = performance.now()
    let frames = 0
    const tick = (now: number) => {
      gaps.push(now - last)
      last = now
      frames += 1
      if (frames >= 8) {
        const averageGap = gaps.reduce((sum, item) => sum + item, 0) / gaps.length
        resolve({ frames, averageGap, maxGap: Math.max(...gaps) })
        return
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    setTimeout(() => {
      if (frames > 0) {
        return
      }
      resolve({ frames: 0, averageGap: 0, maxGap: 0 })
    }, 1200)
  })
}

const probeRendering = () => {
  const root = document.documentElement
  const body = document.body
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  const overflowNodes: string[] = []
  const nodes = Array.from(document.querySelectorAll('body *')).slice(0, 2500)
  for (const node of nodes) {
    const element = node as HTMLElement
    if (element.hidden || element.getClientRects().length === 0) {
      continue
    }
    const style = getComputedStyle(element)
    if (style.position === 'fixed' || style.visibility === 'hidden' || style.display === 'none') {
      continue
    }
    const rect = element.getBoundingClientRect()
    if (rect.width > 0 && (rect.right > viewportWidth + 2 || rect.left < -2)) {
      overflowNodes.push(`${element.tagName.toLowerCase()}.${String(element.className).slice(0, 26)}`)
      if (overflowNodes.length >= 5) {
        break
      }
    }
  }
  let animations = 0
  try {
    animations = document.getAnimations?.().length ?? 0
  } catch {
    animations = -1
  }
  const dialogs = document.querySelectorAll('[role="dialog"], [aria-modal="true"]').length
  const bodyOverflow = getComputedStyle(body).overflow
  return {
    viewportWidth,
    viewportHeight,
    scrollWidth: Math.max(root.scrollWidth, body.scrollWidth),
    scrollHeight: Math.max(root.scrollHeight, body.scrollHeight),
    horizontalOverflow: Math.max(root.scrollWidth, body.scrollWidth) > viewportWidth + 2,
    overflowNodes,
    animations,
    dialogs,
    bodyOverflow,
    visibility: document.visibilityState,
  }
}

/* ---- 04 桥接与报告汇总 ---- */
const bridgeMethods = () => {
  const bridge = (window as Window & { DeepSeekAndroid?: Record<string, unknown> }).DeepSeekAndroid
  if (!bridge) {
    return null
  }
  return Object.keys(bridge)
    .filter((key) => typeof bridge[key] === 'function')
    .sort()
}

/** 跑一次完整自检，返回问题清单、实测事实与已排版的日志正文 */
export const collectDiagnosticReport = async () => {
  const findings: DiagnosticFinding[] = []
  const facts: DiagnosticFact[] = []
  const started = performance.now()

  const idb = await probeIndexedDb()
  facts.push({ area: '本地数据库', detail: idb.detail })
  if (!idb.ok) {
    findings.push({ level: 'problem', area: '本地数据库', detail: idb.detail })
  }

  const ls = probeLocalStorage()
  facts.push({ area: '本机设置存储', detail: ls.detail })
  if (!ls.ok) {
    findings.push({ level: 'problem', area: '本机设置存储', detail: ls.detail })
  }

  for (const [key, label] of JSON_KEYS) {
    const raw = localStorage.getItem(key)
    if (raw === null) {
      facts.push({ area: label, detail: '没有这份数据（未使用过）' })
      continue
    }
    try {
      const parsed = JSON.parse(raw)
      const size = Array.isArray(parsed) ? `${parsed.length} 项` : typeof parsed
      facts.push({ area: label, detail: `JSON 正常，${size}，${raw.length} 字节` })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      facts.push({ area: label, detail: `JSON 解析失败：${detail}` })
      findings.push({ level: 'problem', area: label, detail: `数据损坏，解析失败：${detail}` })
    }
  }

  const audio = probeAudioContext()
  facts.push({ area: '音频引擎', detail: audio.detail })
  if (!audio.ok) {
    findings.push({ level: 'problem', area: '音频引擎', detail: audio.detail })
  }

  const mic = probeNativeMic()
  if (mic === null) {
    facts.push({ area: '麦克风自检', detail: '未执行：当前环境没有 probeMicrophone 桥（浏览器）' })
  } else {
    const detail = mic.ok
      ? `通道正常，原生录到 ${String(mic.read ?? 0)} 个采样，AudioManager 模式 ${String(mic.mode ?? -1)}`
      : `失败于 ${String(mic.stage ?? '未知')} 阶段：${String(mic.error ?? '无错误信息')}（权限 ${
          mic.perm ? '已授予' : '未授予'
        }）`
    facts.push({ area: '麦克风自检', detail })
    if (!mic.ok) {
      findings.push({ level: 'problem', area: '麦克风', detail })
    }
  }

  const methods = bridgeMethods()
  facts.push({
    area: '原生桥',
    detail: methods ? `${methods.length} 个方法：${methods.join('、')}` : '未执行：当前是浏览器环境',
  })

  let storage: { usage?: number; quota?: number } = {}
  try {
    storage = (await navigator.storage?.estimate?.()) ?? {}
  } catch (error) {
    facts.push({
      area: '存储配额',
      detail: `读取失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }
  if (storage.quota) {
    const percent = ((storage.usage ?? 0) / storage.quota) * 100
    const detail = `已用 ${((storage.usage ?? 0) / 1048576).toFixed(1)} MB / ${(
      storage.quota / 1048576
    ).toFixed(1)} MB（${percent.toFixed(1)}%）`
    facts.push({ area: '存储配额', detail })
    if (percent > 90) {
      findings.push({ level: 'problem', area: '存储配额', detail: `接近上限：${detail}` })
    }
  }

  const jsMemory = (
    performance as Performance & {
      memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number }
    }
  ).memory
  const device = readDeviceStats(true)
  if (device === null) {
    facts.push({ area: '设备资源', detail: '未执行：当前环境没有 deviceStats 桥（浏览器）' })
  } else if (typeof device.error === 'string') {
    facts.push({ area: '设备资源', detail: `原生读取失败：${device.error}` })
    findings.push({ level: 'problem', area: '设备资源', detail: `读取失败：${device.error}` })
  } else {
    const mb = (value: unknown) =>
      typeof value === 'number' ? `${(value / 1048576).toFixed(1)} MB` : '未知'
    const total = Number(device.totalMem ?? 0)
    const avail = Number(device.availMem ?? 0)
    const free = Number(device.storageFree ?? 0)
    const cache = Number(device.cacheBytes ?? 0)
    const dataBytes = Number(device.dataBytes ?? 0)
    const heapUsed = Number(device.heapUsed ?? 0)
    const heapMax = Number(device.heapMax ?? 0)
    const detail = `内存 可用 ${mb(avail)} / 共 ${mb(total)}，低内存标记 ${
      device.lowMemory ? '是' : '否'
    }；应用缓存 ${mb(cache)}，应用数据 ${mb(dataBytes)}，WebView 存储 ${mb(
      Number(device.webviewBytes ?? 0)
    )}；机身剩余 ${mb(free)}；Java 堆 ${mb(heapUsed)} / ${mb(heapMax)}；JS 堆 ${
      jsMemory
        ? `${mb(jsMemory.usedJSHeapSize)} / ${mb(jsMemory.jsHeapSizeLimit)}`
        : '当前内核不提供'
    }`
    facts.push({ area: '设备资源', detail })
    if (device.lowMemory) {
      findings.push({ level: 'problem', area: '设备内存', detail: '系统报告当前处于低内存状态' })
    }
    if (total > 0 && avail / total < 0.12) {
      findings.push({ level: 'problem', area: '设备内存', detail: `可用内存低于 12%：${detail}` })
    }
    if (free > 0 && free < 500 * 1048576) {
      findings.push({
        level: 'problem',
        area: '设备存储',
        detail: `机身剩余不足 500 MB：${mb(free)}`,
      })
    }
    if (cache > 200 * 1048576) {
      findings.push({ level: 'problem', area: '应用缓存', detail: `缓存偏大：${mb(cache)}` })
    }
  }

  const previous = readStoredJson(SESSION_LOG_STORAGE_KEY)
  facts.push({
    area: '上次运行快照',
    detail: previous ? '有一份，已一并写入日志正文' : '没有（本次是首次记录或已清空）',
  })

  const unreadable = getUnreadableRecordCount()
  facts.push({ area: '不可读记录', detail: `${unreadable} 条` })
  if (unreadable > 0) {
    findings.push({ level: 'problem', area: '本地记录', detail: `${unreadable} 条记录读不出来` })
  }

  const state = useChatStore.getState()
  facts.push({
    area: '对话数据',
    detail: `会话 ${state.sessions.length} 个，缓存 ${Object.keys(state.sessionCache).length} 个，正在生成 ${
      Object.keys(state.streaming).length
    } 个`,
  })
  if (state.sessions.length > 800) {
    findings.push({
      level: 'problem',
      area: '会话数量',
      detail: `${state.sessions.length} 个会话，列表与启动加载会明显变慢，建议归档或导出旧会话`,
    })
  }
  if (state.initError) {
    findings.push({ level: 'problem', area: '初始化', detail: String(state.initError) })
  }
  if (!state.ready) {
    findings.push({ level: 'problem', area: '初始化', detail: '数据层尚未就绪' })
  }

  facts.push({
    area: '网络',
    detail: navigator.onLine ? '系统报告在线' : '系统报告离线',
  })
  if (!navigator.onLine) {
    findings.push({ level: 'problem', area: '网络', detail: '系统报告当前离线，请求会直接失败' })
  }

  const loop = await probeEventLoop()
  const frames = await probeFrames()
  facts.push({
    area: '事件循环与帧',
    detail: `定时器迟到 ${Math.max(0, Math.round(loop.lagMs))} ms；${
      frames
        ? `采样 ${frames.frames} 帧，平均 ${frames.averageGap.toFixed(1)} ms，最长 ${frames.maxGap.toFixed(1)} ms`
        : '页面不在前台，不执行帧采样'
    }`,
  })
  if (loop.lagMs > 140) {
    findings.push({
      level: 'problem',
      area: '主线程',
      detail: `事件循环迟到 ${Math.round(loop.lagMs)} ms，主线程正被长任务占用`,
    })
  }
  if (frames && frames.frames >= 6 && frames.maxGap > 120) {
    findings.push({
      level: 'warning',
      area: '渲染帧',
      detail: `单帧间隔达到 ${frames.maxGap.toFixed(1)} ms，页面动画或布局可能卡顿`,
    })
  }

  const rendering = probeRendering()
  facts.push({
    area: '渲染与页面',
    detail: `视口 ${rendering.viewportWidth}×${rendering.viewportHeight}，文档 ${
      rendering.scrollWidth
    }×${rendering.scrollHeight}，动画 ${rendering.animations} 个，弹层 ${
      rendering.dialogs
    } 个，body.overflow=${rendering.bodyOverflow}，visibility=${rendering.visibility}`,
  })
  if (rendering.horizontalOverflow) {
    findings.push({
      level: 'problem',
      area: '渲染溢出',
      detail: `文档宽度 ${rendering.scrollWidth} 超过视口 ${rendering.viewportWidth}，存在横向溢出${
        rendering.overflowNodes.length ? `：${rendering.overflowNodes.join('、')}` : ''
      }`,
    })
  }
  if (rendering.dialogs > 0 && rendering.bodyOverflow !== 'hidden') {
    findings.push({
      level: 'warning',
      area: '弹层状态',
      detail: `有 ${rendering.dialogs} 个弹层打开，但 body 未锁定滚动，背景可能跟着滚动`,
    })
  }

  if (jsMemory) {
    const ratio = jsMemory.usedJSHeapSize / Math.max(1, jsMemory.jsHeapSizeLimit)
    facts.push({
      area: 'JS 进程内存',
      detail: `${(jsMemory.usedJSHeapSize / 1048576).toFixed(1)} MB / ${(
        jsMemory.jsHeapSizeLimit / 1048576
      ).toFixed(1)} MB（${(ratio * 100).toFixed(1)}%）`,
    })
    if (ratio > 0.82) {
      findings.push({
        level: 'warning',
        area: '进程内存',
        detail: `JS 堆占用达到 ${(ratio * 100).toFixed(1)}%，再加载长会话容易触发回收卡顿`,
      })
    }
  }

  const promptStatus = readPromptCacheStatus()
  const promptSamples = readPromptCacheSamples()
  const latest = promptStatus.latest
  const previousSample = promptSamples
    .filter((item) => item.sessionId === latest?.sessionId && item.at < (latest?.at ?? 0))
    .sort((a, b) => b.at - a.at)[0]
  facts.push({
    area: '提示词分层',
    detail: latest
      ? `system 静态段 ${latest.systemChars} 字（${latest.systemHash}），尾部 turnContext ${
          latest.turnContextChars
        } 字、latest_reminder ${latest.latestReminderChars} 字；消息 ${
          latest.messageCount
        } 条，历史 ${latest.historyTurns} 轮，前缀链 ${
          latest.messageChain?.length ?? 0
        } 条，请求指纹 ${latest.requestHash || '无'}，压缩=${latest.compacted ? '是' : '否'}`
      : '还没有请求样本；先完成一次带 usage 的回复后再看',
  })
  facts.push({
    area: '缓存命中',
    detail:
      latest && promptStatus.latestRate !== null
        ? `最新 ${(promptStatus.latestRate * 100).toFixed(1)}%，平均 ${(
            (promptStatus.averageRate ?? 0) * 100
          ).toFixed(1)}%，样本 ${promptStatus.samples} 条；缓存字段=${
            latest.usage.cache_fields_present === false ? '缺失' : '有'
          }；scope=${latest.scope}`
        : '暂无缓存样本',
  })
  const promptConfig = useSettings.getState()
  const savedPromptAudit = auditSystemText(promptConfig.systemPrompt)
  facts.push({
    area: '手写与角色提示词',
    detail: `系统提示词 ${promptConfig.systemPrompt.length} 字，动态标记 ${
      savedPromptAudit.dynamicMarkers.length
    } 个，未替换占位符 ${savedPromptAudit.unresolvedPlaceholders.length} 个；角色扮演=${
      promptConfig.roleplayEnabled ? '开' : '关'
    }，世界书注入=${promptConfig.worldbookInject ? '开' : '关'}，自动压缩=${
      promptConfig.autoCompact ? '开' : '关'
    }`,
  })
  if (savedPromptAudit.dynamicMarkers.length > 0) {
    findings.push({
      level: 'problem',
      area: '系统提示词',
      detail: `系统提示词里含动态段：${savedPromptAudit.dynamicMarkers.join('、')}；它进入 system 后会逐轮改写前缀`,
    })
  }
  if (savedPromptAudit.unresolvedPlaceholders.length > 0) {
    findings.push({
      level: 'problem',
      area: '提示词占位符',
      detail: `拼接前仍有未替换占位符：${savedPromptAudit.unresolvedPlaceholders.join('、')}`,
    })
  }
  if (latest) {
    const stable =
      previousSample && previousSample.configHash === latest.configHash
        ? latest.systemHash === previousSample.systemHash
        : null
    facts.push({
      area: '静态前缀稳定性',
      detail:
        stable === null
          ? '配置刚变化或没有同配置样本，暂无可比对象'
          : stable
            ? `同一配置下 system 指纹一致（${latest.systemHash}），静态段没有随轮次变化`
            : `同一配置下 system 指纹从 ${previousSample?.systemHash} 变成 ${latest.systemHash}，静态段被改写`,
    })
    if (stable === false) {
      findings.push({
        level: 'problem',
        area: '静态前缀',
        detail: '同一配置下 system 指纹发生变化，后续历史会从 system 之后整段未命中',
      })
    }
    const activeMarkers = [...latest.systemDynamicMarkers, ...latest.unresolvedPlaceholders]
    if (activeMarkers.length > 0) {
      findings.push({
        level: 'problem',
        area: '提示词污染',
        detail: `system 中检测到动态段或未替换占位符：${activeMarkers.join('、')}`,
      })
    }
  }

  const diagnosed = new Set<string>()
  for (const sampleSession of Array.from(
    new Set(promptSamples.slice(-12).map((item) => item.sessionId))
  )) {
    const diagnosis = diagnosePromptCache(promptSamples, sampleSession)
    if (!diagnosis) {
      continue
    }
    const key = `${diagnosis.area}|${diagnosis.detail}`
    if (diagnosed.has(key)) {
      continue
    }
    diagnosed.add(key)
    findings.push({
      level: diagnosis.level,
      area: diagnosis.area,
      detail: `${diagnosis.detail} 原因：${diagnosis.causes.join('；')} 证据：${diagnosis.evidence.join('；')}`,
    })
  }

  const cachedSessions = Object.values(state.sessionCache) as Array<{
    messages?: Array<{ id?: string; role?: string }>
  }>
  let duplicateIds = 0
  let malformedMessages = 0
  for (const session of cachedSessions) {
    if (!Array.isArray(session.messages)) {
      malformedMessages += 1
      continue
    }
    const ids = new Set<string>()
    for (const message of session.messages) {
      if (!message.id || !message.role) {
        malformedMessages += 1
      } else if (ids.has(message.id)) {
        duplicateIds += 1
      } else {
        ids.add(message.id)
      }
    }
  }
  facts.push({
    area: '数据完整性',
    detail: `内存中的会话 ${cachedSessions.length} 个，缺字段消息 ${malformedMessages} 条，重复消息 ID ${duplicateIds} 个`,
  })
  if (malformedMessages > 0 || duplicateIds > 0) {
    findings.push({
      level: 'problem',
      area: '数据完整性',
      detail: `缺字段消息 ${malformedMessages} 条，重复消息 ID ${duplicateIds} 个；编辑、分支或导入可能留下了半条记录`,
    })
  }

  const badSources = useSettings
    .getState()
    .characterCards.filter((card) => {
      const raw = (card.sourceUrl ?? '').trim()
      return Boolean(raw) && normalizeSourceUrl(raw).trim() !== raw
    })
  facts.push({
    area: '角色来源链接',
    detail: `全部角色卡 ${useSettings.getState().characterCards.length} 张，疑似无效链接 ${badSources.length} 张`,
  })
  if (badSources.length > 0) {
    findings.push({
      level: 'problem',
      area: '角色来源',
      detail: `来源链接未通过校验：${badSources.map((card) => card.name || card.id).join('、')}；请在角色卡里改正或清空`,
    })
  }

  const config = useSettings.getState().chatConfig
  const endpoint = config.endpoint.trim()
  if (endpoint && !/^https?:\/\//i.test(endpoint)) {
    findings.push({
      level: 'problem',
      area: '接口地址',
      detail: '自定义接口地址不是 http/https 开头，请求会被设置页拒绝或落到默认端点',
    })
  }
  facts.push({
    area: '接口配置',
    detail: `协议=${config.format}，模型=${config.model || '默认'}，端点=${
      endpoint ? '已填写（地址不外泄）' : '官方默认'
    }`,
  })

  const report = {
    generatedAt: new Date().toISOString(),
    version:
      document.querySelector('meta[name="application-version"]')?.getAttribute('content') ?? null,
    platform: android ? 'android-webview' : 'web',
    userAgent: navigator.userAgent,
    screen: `${window.innerWidth}×${window.innerHeight}@${devicePixelRatio}`,
    secureContext: window.isSecureContext,
    elapsedMs: Math.round(performance.now() - started),
    findings,
    facts,
    recentErrors: errors,
    device,
    interactions: interactions.slice(-40),
    stalls: stalls.slice(-20),
    previousSession: previous,
  }

  const lines: string[] = [
    'DeepSaga 诊断日志',
    '======================',
    `生成时间：${report.generatedAt}`,
    `版本：${report.version ?? '未知'}`,
    `平台：${report.platform}`,
    `屏幕：${report.screen}`,
    `安全上下文：${report.secureContext ? '是' : '否'}`,
    `自检耗时：${report.elapsedMs} ms`,
    '',
    `一、发现的问题（${findings.length} 项）`,
  ]
  if (findings.length === 0) {
    lines.push('本次自检没有发现异常。这不代表功能都正常，只代表下面这些检查项都通过。')
  } else {
    findings.forEach((item, index) => {
      lines.push(
        `${index + 1}. ${item.level === 'warning' ? '[提醒] ' : ''}[${item.area}] ${item.detail}`
      )
    })
  }
  lines.push('', '二、实测项（每项都是本次真实执行的结果）')
  for (const fact of facts) {
    lines.push(`- ${fact.area}：${fact.detail}`)
  }
  lines.push('', `三、界面捕获的错误（${errors.length} 条，最多保留 20 条）`)
  if (errors.length === 0) {
    lines.push('- 本次运行没有捕获到未处理异常')
  } else {
    for (const item of errors) {
      lines.push(`- ${item.at} [${item.source}] ${item.message}`)
    }
  }
  lines.push('', '四、设备与应用占用（判断软件还是设备）')
  if (device === null || typeof device.error === 'string') {
    lines.push('- 当前环境读不到原生设备数据')
  } else {
    const mb = (value: unknown) =>
      typeof value === 'number' ? `${(value / 1048576).toFixed(1)} MB` : '未知'
    lines.push(
      `- 运行内存：可用 ${mb(device.availMem)} / 共 ${mb(device.totalMem)}，低内存=${
        device.lowMemory ? '是' : '否'
      }，阈值 ${mb(device.threshold)}`,
      `- Java 堆：${mb(device.heapUsed)} / 上限 ${mb(device.heapMax)}`,
      `- JS 堆：${jsMemory ? `${mb(jsMemory.usedJSHeapSize)} / 上限 ${mb(jsMemory.jsHeapSizeLimit)}` : '当前内核不提供'}`,
      `- 应用缓存：${mb(device.cacheBytes)}`,
      `- 应用数据：${mb(device.dataBytes)}`,
      `- WebView 存储：${mb(Number(device.webviewBytes ?? 0))}`,
      `- 机身存储：剩余 ${mb(device.storageFree)} / 共 ${mb(device.storageTotal)}`
    )
  }

  lines.push('', `五、最近操作轨迹（${interactions.length} 条，最多 40 条）`)
  if (interactions.length === 0) {
    lines.push('- 没有记录到操作')
  } else {
    for (const item of interactions.slice(-30)) {
      lines.push(`- ${item.at} ${item.action}「${item.target}」，距上次操作 ${item.gapMs} ms`)
    }
  }

  lines.push('', `六、卡顿记录（${stalls.length} 条，两帧间隔超过 200ms 记一次）`)
  if (stalls.length === 0) {
    lines.push('- 本次运行没有出现超过 200ms 的主线程停顿')
  } else {
    for (const item of stalls) {
      lines.push(`- ${item.at} 停顿 ${item.ms} ms，发生在「${item.during}」`)
    }
  }

  lines.push('', '七、上次运行留下的快照（强制退出前落盘）')
  if (previous) {
    lines.push(JSON.stringify(previous, null, 2))
  } else {
    lines.push('- 没有')
  }

  lines.push('', '八、环境', `- UA：${navigator.userAgent}`)

  return { report, text: lines.join('\n') }
}

/* ---- 05 报告落盘 ---- */
/** 跑自检并把日志写成文件；Android 走系统保存，浏览器直接下载 */
export const saveDiagnosticReport = async () => {
  const { report, text } = await collectDiagnosticReport()
  const stamp = new Date()
  const name = `deepseek_diagnose-${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, '0')}${String(
    stamp.getDate()
  ).padStart(2, '0')}-${String(stamp.getHours()).padStart(2, '0')}${String(
    stamp.getMinutes()
  ).padStart(2, '0')}.txt`
  const blob = new Blob([text], { type: 'text/plain' })
  if (android) {
    const saved = await saveAndroidHistory(name, blob)
    return { saved, name, findings: report.findings }
  }
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return { saved: true, name, findings: report.findings }
}

/* ============================================================================
 * 功能区：应用外壳 / diagnostics 结束
 * ========================================================================== */
