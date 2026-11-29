/* ============================================================================
 * 功能区：回归与构建辅助 / test-session-normalize · 会话消息兜底归一
 * 职责：导入归档或旧库记录字段缺失 / 类型不符时，normalizeSession 必须清洗为
 *    可装配的形状：丢弃非法条目、去重、补齐缺失数组与状态、修复断裂链接，
 *    保证打开会话与发送请求不被一条坏消息打断。
 * 关联：被测 services/chat/branches；不写入产品数据。
 * ========================================================================== */

import assert from 'node:assert/strict'

const { normalizeSession, getVisibleMessages } = await import('../src/services/chat/branches.ts')

// 场景一：残缺记录。messages 为 null、条目缺 id / 角色非法、重复 id、
// 用户消息 files/content 为 null、助手 blocks 为 null / status 非法。
const broken = {
  id: 'broken',
  title: '残缺导入',
  createdAt: 1,
  updatedAt: 2,
  rootMessageId: undefined,
  messages: [
    null,
    { id: 'u1', role: 'user', content: '你好', files: null, createdAt: 10 },
    { id: 'u1', role: 'user', content: '重复条目', files: [], createdAt: 11 },
    { id: 'a1', role: 'assistant', createdAt: 20, model: null, status: 'weird-status', blocks: null },
    { id: 'x', role: 'system', content: '角色非法应被丢弃' },
    { role: 'assistant', content: '缺 id 应被丢弃' },
  ],
}
const fixed = normalizeSession(broken)
assert.ok(Array.isArray(fixed.messages), 'messages 必须归一为数组')
assert.equal(fixed.messages.length, 2, '非法与重复条目必须被剔除，只保留两条有效消息')
const [u1, a1] = fixed.messages
assert.equal(u1.role, 'user')
assert.equal(u1.content, '你好')
assert.deepEqual(u1.files, [], 'files 缺失时兜底为空数组')
assert.equal(a1.role, 'assistant')
assert.deepEqual(a1.blocks, [], 'blocks 缺失时兜底为空数组')
assert.equal(a1.status, 'done', '非法助手状态兜底为 done')
// 旧版线性记录：父子链按顺序重建，根落到首条消息。
assert.equal(fixed.rootMessageId, 'u1')
assert.equal(u1.parentId, null)
assert.equal(u1.selectedChildId, 'a1')
assert.equal(a1.parentId, 'u1')
assert.equal(a1.selectedChildId, undefined)

// 场景二：健康分支链路必须原样保留，不得被顺序修复拍平。
const branched = {
  id: 'branched',
  title: '分叉会话',
  createdAt: 1,
  updatedAt: 2,
  rootMessageId: 'u1',
  messages: [
    { id: 'u1', role: 'user', parentId: null, selectedChildId: 'a1', content: '问', files: [], createdAt: 100 },
    { id: 'a1', role: 'assistant', parentId: 'u1', selectedChildId: 'u2', createdAt: 200, model: null, status: 'done', blocks: [{ type: 'text', text: '答' }] },
    { id: 'u2', role: 'user', parentId: 'a1', content: '追问', files: [], createdAt: 300 },
  ],
}
const normalizedBranch = normalizeSession(branched)
assert.equal(normalizedBranch.messages[0].selectedChildId, 'a1', '活动子链接必须保留')
assert.equal(normalizedBranch.messages[1].selectedChildId, 'u2', '活动子链接必须保留')
const visible = getVisibleMessages(normalizedBranch).map((m) => m.id)
assert.deepEqual(visible, ['u1', 'a1', 'u2'], '可见分支链路必须完整可达')

// 场景三：指向已不存在节点的链接被清除，根回退到首条消息。
const dangling = normalizeSession({
  id: 'dangling',
  title: '断链',
  createdAt: 1,
  updatedAt: 2,
  rootMessageId: 'ghost',
  messages: [
    { id: 'u1', role: 'user', parentId: null, selectedChildId: 'ghost-child', content: '首条', files: [], createdAt: 1 },
  ],
})
assert.equal(dangling.rootMessageId, 'u1', '根节点失效时回退到首条消息')
assert.equal(dangling.messages[0].selectedChildId, undefined, '悬空子链接必须清除')

console.log('session normalize regression: ok')
