/* ============================================================================
 * 功能区：回归与构建辅助 / test-prompt-binding · 提示词会话绑定
 * 职责：系统提示词与自定义角色扮演预设的同级互斥、双侧置灰与内置助手关闭口径。
 * 分区：01 夹具与固定输入；02 绑定互斥；03 界面接线断言
 * 关联：被测模块 services/settings、components/settings/AndroidSettings；
 *    由 pnpm 脚本直接执行。
 * 导出：无（独立可执行脚本）
 * 边界：只执行本地回归，不写入真实用户数据；Node 环境下持久化读取/写入为空实现。
 * ========================================================================== */

/**
 * 提示词绑定回归：
 * 1. 系统提示词与自定义预设处于同级身份来源，已选会话不能重复绑定；
 * 2. 保存任一侧绑定时，另一侧重复会话自动剔除；
 * 3. 填写或启用自定义预设时，内置 AI 助手提示词自动关闭；
 * 4. Android 选择器为两侧冲突会话提供置灰入口，避免误触。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const storage = new Map()
globalThis.window = {}
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
}

const {
  useSettings,
  setSystemPrompt,
  setSystemPromptBinding,
  setPersonaPromptBinding,
  setDefaultPromptEnabled,
  setBasicRoleplayEnabled,
  setSuppressionPersonaEnabled,
  setSuppressionPersona,
  inheritSystemPromptBinding,
  inheritPersonaPromptBinding,
  freezePromptSourceSessions,
  upsertPromptLock,
  clearPromptLocks,
  resolvePromptIsolation,
  pruneSessionPromptBindings,
  pruneInvalidSessionPromptBindings,
  getSessionSystemPrompt,
  setSessionSystemPrompt,
  setSessionLockEnabled,
} = await import('../src/services/settings.ts')

useSettings.setState({
  systemPrompt: '系统身份',
  suppressionPersona: '自定义预设',
  suppressionPersonaEnabled: false,
  basicRoleplayEnabled: true,
  defaultPromptEnabled: true,
  promptSessionIds: ['system-a', 'shared'],
  personaSessionIds: ['shared', 'persona-a'],
})

setSystemPromptBinding(['system-a', 'shared'])
let state = useSettings.getState()
assert.deepEqual(state.promptSessionIds, ['system-a'], '系统提示词绑定不得保留预设已选会话')
assert.deepEqual(state.personaSessionIds, ['shared', 'persona-a'], '剔除系统侧重复会话后保留预设会话')

setPersonaPromptBinding(['persona-a', 'shared'])
state = useSettings.getState()
assert.deepEqual(state.personaSessionIds, ['persona-a', 'shared'], '预设绑定应保留已选会话')
assert.deepEqual(state.promptSessionIds, ['system-a'], '预设侧重复会话必须从系统侧剔除')

useSettings.setState({ defaultPromptEnabled: true })
setSuppressionPersonaEnabled(true)
assert.equal(useSettings.getState().defaultPromptEnabled, false, '启用自定义预设时内置助手提示词必须关闭')

useSettings.setState({ defaultPromptEnabled: true })
setSuppressionPersona('  同等级角色扮演预设  ')
assert.equal(useSettings.getState().defaultPromptEnabled, false, '填写自定义预设时内置助手提示词必须关闭')
assert.equal(useSettings.getState().suppressionPersona, '  同等级角色扮演预设  ')

useSettings.setState({
  defaultPromptEnabled: true,
  systemPromptEnabled: false,
  basicRoleplayEnabled: false,
  suppressionPersonaEnabled: false,
})
setSystemPrompt('只填一个字')
state = useSettings.getState()
assert.equal(state.defaultPromptEnabled, false, '手写系统提示词填入任意内容后官方人格必须关闭')
assert.equal(state.systemPromptEnabled, true, '手写身份来源填入后必须恢复注入开关')

setDefaultPromptEnabled(true)
state = useSettings.getState()
assert.equal(state.defaultPromptEnabled, true, '重新开启官方人格后官方开关保持开启')
assert.equal(state.systemPromptEnabled, false, '官方人格开启时手写系统提示词开关必须关闭')
assert.equal(state.suppressionPersonaEnabled, false, '官方人格开启时自定义预设开关必须关闭')
assert.equal(state.basicRoleplayEnabled, false, '官方人格开启时基础扮演开关必须关闭')

setBasicRoleplayEnabled(true)
assert.equal(useSettings.getState().defaultPromptEnabled, false, '开启基础扮演时官方人格必须关闭')
setBasicRoleplayEnabled(false)
assert.equal(useSettings.getState().suppressionPersonaEnabled, false, '关闭基础扮演时依赖它的自定义预设必须关闭')

setSuppressionPersonaEnabled(true)
state = useSettings.getState()
assert.equal(state.basicRoleplayEnabled, true, '启用自定义预设时必须挂到基础扮演模式下')
assert.equal(state.defaultPromptEnabled, false, '启用自定义预设时官方人格必须关闭')

useSettings.setState({
  promptSessionIds: ['source-system'],
  personaSessionIds: ['source-persona'],
})
inheritSystemPromptBinding('source-system', 'new-system')
inheritPersonaPromptBinding('source-persona', 'new-persona')
state = useSettings.getState()
assert.deepEqual(state.promptSessionIds, ['source-system', 'new-system'], '新会话应继承来源会话的系统提示词绑定')
assert.deepEqual(state.personaSessionIds, ['source-persona', 'new-persona'], '新会话应继承来源会话的自定义预设绑定')

inheritSystemPromptBinding('missing-source', 'again-system')
assert.deepEqual(useSettings.getState().promptSessionIds, ['source-system', 'new-system'], '来源会话未绑定时不得凭空追加新会话')

useSettings.setState({ promptSessionIds: null, personaSessionIds: null })
inheritSystemPromptBinding('source-system', 'global-system')
inheritPersonaPromptBinding('source-persona', 'global-persona')
state = useSettings.getState()
assert.equal(state.promptSessionIds, null, '旧版全局继承记录保持 null，不强行展开成显式数组')
assert.equal(state.personaSessionIds, null, '旧版全局继承记录保持 null，不强行展开成显式数组')

useSettings.setState({
  systemPrompt: '冻结后的系统身份',
  suppressionPersona: '冻结后的预设身份',
  systemPromptEnabled: true,
  suppressionPersonaEnabled: true,
  basicRoleplayEnabled: true,
  promptSessionIds: ['locked-system'],
  personaSessionIds: ['locked-persona'],
  promptLocks: {},
})
assert.equal(freezePromptSourceSessions('system'), 1, '关闭系统提示词前必须冻结绑定会话快照')
assert.equal(freezePromptSourceSessions('persona'), 1, '关闭自定义预设前必须冻结绑定会话快照')
state = useSettings.getState()
assert.equal(state.promptLocks['locked-system'].source, 'system', '系统提示词快照必须保留来源类型')
assert.equal(state.promptLocks['locked-system'].text, '冻结后的系统身份', '系统提示词快照必须保留正文')
assert.equal(state.promptLocks['locked-persona'].source, 'persona', '自定义预设快照必须保留来源类型')
assert.equal(state.promptLocks['locked-persona'].text, '冻结后的预设身份', '自定义预设快照必须保留正文')

upsertPromptLock('locked-system', 'system', '更新后的系统身份')
state = useSettings.getState()
assert.equal(state.promptLocks['locked-system'].text, '更新后的系统身份', '重新开启并更新后必须刷新会话快照')
upsertPromptLock('locked-system', 'system', '   ')
assert.equal(
  useSettings.getState().promptLocks['locked-system'].text,
  '更新后的系统身份',
  '空文本不得覆盖既有冻结快照'
)

clearPromptLocks('persona')
state = useSettings.getState()
assert.equal(state.promptLocks['locked-persona'], undefined, '按来源清理时只能移除对应预设快照')
assert.equal(state.promptLocks['locked-system'].source, 'system', '按来源清理时保留另一来源快照')
clearPromptLocks()
assert.deepEqual(useSettings.getState().promptLocks, {}, '复位角色表达设定时清空全部冻结快照')

// 隔离区判定：只有显式数组成员才算隔离；旧版全局记录 null 不进入隔离模型。
useSettings.setState({ promptSessionIds: ['iso-sys'], personaSessionIds: ['iso-per'] })
let isolation = resolvePromptIsolation(
  useSettings.getState().promptSessionIds,
  useSettings.getState().personaSessionIds,
  'iso-sys'
)
assert.equal(isolation.systemIsolated, true, '系统侧显式绑定会话应判定为系统隔离')
assert.equal(isolation.personaIsolated, false, '同一会话不得同时计入预设隔离')
isolation = resolvePromptIsolation(null, null, 'legacy-global')
assert.equal(isolation.systemIsolated, false, '旧版全局记录不得视为显式隔离')
assert.equal(isolation.personaIsolated, false, '旧版全局记录不得视为显式隔离')

// 删除会话级联：从两侧隔离绑定与冻结快照中一并移除。
useSettings.setState({
  promptSessionIds: ['keep-sys', 'gone'],
  personaSessionIds: ['gone', 'keep-per'],
  promptLocks: {
    gone: { source: 'system', text: '待删快照', savedAt: 1 },
    'keep-sys': { source: 'system', text: '保留快照', savedAt: 1 },
  },
})
pruneSessionPromptBindings('gone')
state = useSettings.getState()
assert.deepEqual(state.promptSessionIds, ['keep-sys'], '删除会话后必须从系统隔离列表移除')
assert.deepEqual(state.personaSessionIds, ['keep-per'], '删除会话后必须从预设隔离列表移除')
assert.equal(state.promptLocks['gone'], undefined, '删除会话后必须移除其冻结快照')
assert.equal(state.promptLocks['keep-sys'].text, '保留快照', '未删除会话的快照必须保留')

// 隔离会话修改提示词后，冻结快照即时同步，下一轮装配即按新内容生效。
useSettings.setState({
  systemPrompt: '旧身份',
  promptSessionIds: ['locked-sys'],
  promptLocks: { 'locked-sys': { source: 'system', text: '旧身份', savedAt: 1 } },
})
setSystemPrompt('新身份')
state = useSettings.getState()
assert.equal(state.promptLocks['locked-sys'].text, '新身份', '隔离会话快照必须随提示词修改即时刷新')

// 全量历史替换：只保留仍存在会话的绑定与快照。
useSettings.setState({
  promptSessionIds: ['alive', 'gone'],
  personaSessionIds: ['alive-per', 'gone-per'],
  promptLocks: {
    alive: { source: 'system', text: '保留', savedAt: 1 },
    gone: { source: 'system', text: '丢弃', savedAt: 1 },
  },
})
pruneInvalidSessionPromptBindings(new Set(['alive', 'alive-per']))
state = useSettings.getState()
assert.deepEqual(state.promptSessionIds, ['alive'], '全量替换后系统隔离列表只保留有效会话')
assert.deepEqual(state.personaSessionIds, ['alive-per'], '全量替换后预设隔离列表只保留有效会话')
assert.equal(state.promptLocks['gone'], undefined, '全量替换后失效快照必须移除')
assert.equal(state.promptLocks['alive'].text, '保留', '全量替换后有效快照必须保留')

// 会话级提示词快捷入口：填写即自动进入隔离区，留空回到全局；取消勾选不移除正文。
useSettings.setState({ promptSessionIds: [], personaSessionIds: [], promptLocks: {} })
setSessionSystemPrompt('quick-a', '  本对话专属提示词  ')
state = useSettings.getState()
assert.equal(getSessionSystemPrompt('quick-a'), '本对话专属提示词', '会话级快照应回填已保存正文')
assert.equal(state.promptLocks['quick-a'].source, 'system', '会话级快照来源应为系统提示词')
assert.equal(state.promptLocks['quick-a'].enabled, true, '新保存快照默认生效')
assert.ok(state.promptSessionIds.includes('quick-a'), '填写后自动加入系统隔离列表')
assert.ok(!state.personaSessionIds.includes('quick-a'), '系统侧会话不得同时留在预设列表')

setSessionLockEnabled('quick-a', 'system', false)
state = useSettings.getState()
assert.equal(state.promptLocks['quick-a'].enabled, false, '取消勾选只停用快照、保留正文')
assert.ok(!state.promptSessionIds.includes('quick-a'), '停用会话从隔离列表移除、回到全局链路')
assert.equal(state.promptLocks['quick-a'].text, '本对话专属提示词', '停用后正文不得被移除')

setSessionLockEnabled('quick-a', 'system', true)
state = useSettings.getState()
assert.equal(state.promptLocks['quick-a'].enabled, true, '重新勾选后快照恢复生效')
assert.ok(state.promptSessionIds.includes('quick-a'), '重新勾选会话回到隔离列表')

setSessionSystemPrompt('quick-a', '   ')
state = useSettings.getState()
assert.equal(getSessionSystemPrompt('quick-a'), '', '留空后不返回会话级正文、跟随全局')
assert.equal(state.promptLocks['quick-a'], undefined, '留空后快照被清除')
assert.ok(!state.promptSessionIds.includes('quick-a'), '留空后从系统隔离列表移除')
assert.ok(!state.personaSessionIds.includes('quick-a'), '留空后从预设隔离列表移除')

const root = new URL('../', import.meta.url)
const androidSettings = readFileSync(new URL('src/components/settings/AndroidSettings.tsx', root), 'utf8')

assert.match(androidSettings, /popup === 'promptSessions'/, '系统提示词会话选择弹窗必须保留')
assert.match(androidSettings, /popup === 'personaSessions'/, '自定义预设会话选择弹窗必须存在')
assert.match(androidSettings, /popup === 'promptLockNotice'/, '关闭后旧对话已隔离提示弹窗必须存在')
assert.match(androidSettings, /const toggleSystemPrompt = \(\) =>/, '系统提示词关闭流程必须先冻结旧对话')
assert.match(androidSettings, /const toggleSuppressionPersona = \(\) =>/, '自定义预设关闭流程必须先冻结旧对话')
assert.match(androidSettings, /const toggleBasicRoleplay = \(\) =>/, '基础扮演关闭流程必须先冻结自定义预设旧对话')
assert.match(androidSettings, /const toggleDefaultPrompt = \(\) =>/, '官方人格开启流程必须先冻结自定义身份旧对话')
assert.match(androidSettings, /freezePromptSourceSessions\('system'\)/, '系统提示词冻结入口必须接入设置页')
assert.match(androidSettings, /freezePromptSourceSessions\('persona'\)/, '自定义预设冻结入口必须接入设置页')
assert.match(androidSettings, /const disabled = personaBoundIds\.includes\(session\.id\)/, '系统侧必须置灰预设已选会话')
assert.match(androidSettings, /const disabled = systemBoundIds\.includes\(session\.id\)/, '预设侧必须置灰系统已选会话')
assert.match(androidSettings, /setPersonaPromptBinding\(personaDraftIds \?\? \[\]\)/, '预设弹窗确认必须落盘绑定')
assert.match(androidSettings, /setSystemPromptBinding\(promptDraftIds \?\? \[\]\)/, '系统弹窗确认必须落盘绑定')
assert.match(androidSettings, /setSessionLockEnabled\(session\.id, 'system', !active\)/, '系统隔离区勾选必须切换生效状态')
assert.match(androidSettings, /setSessionLockEnabled\(session\.id, 'persona', !active\)/, '预设隔离区勾选必须切换生效状态')

const settingsSource = readFileSync(new URL('src/services/settings.ts', root), 'utf8')
assert.match(settingsSource, /personaSessionIds: string\[\] \| null/, '设置类型必须携带预设会话绑定')
assert.match(settingsSource, /personaSessionIds: 'replica:persona-session-ids'/, '预设绑定必须有独立存储键')
assert.match(settingsSource, /promptLocks: PromptLockMap/, '设置类型必须携带会话冻结快照')
assert.match(settingsSource, /promptLocks: 'replica:prompt-locks'/, '冻结快照必须有独立存储键')
assert.match(settingsSource, /export const getSessionSystemPrompt/, '会话级提示词读取入口必须存在')
assert.match(settingsSource, /export const setSessionSystemPrompt/, '会话级提示词保存入口必须存在')
assert.match(settingsSource, /export const setSessionLockEnabled/, '隔离区勾选开关入口必须存在')
assert.match(
  settingsSource,
  /systemPromptEnabled: read\(KEYS\.systemPromptEnabled\) === 'true'/,
  '系统提示词开关必须按持久化值读回，不能被官方人格默认状态强制关闭'
)
assert.match(
  settingsSource,
  /suppressionPersonaEnabled: read\(KEYS\.suppressionPersonaEnabled\) === 'true'/,
  '自定义预设开关必须按持久化值读回，不能被官方人格默认状态强制关闭'
)

console.log('prompt binding regression: ok')
