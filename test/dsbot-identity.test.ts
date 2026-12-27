// 身份四方法单元测试：resolveReturnTarget / resolveDispatchingBot / resolveReceiptTarget / isCurrentBotSession。
// 逐例覆盖 id/name/role/alias/sessionId 命中、session- 字面、永不抛的失败语义，
// 以及四层降级与老账 dispatcherBotId 兼容。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import { createIdentity } from '../src/dsbot/identity'
import { resolveBotOfSession } from '../src/bot-state'

const TMP_ROOT = uniqueTmpRoot('identity')
const STATE = join(TMP_ROOT, 'state.json')

function writeState(bots: Record<string, unknown>): void {
  mkdirSync(TMP_ROOT, { recursive: true })
  writeFileSync(STATE, JSON.stringify({ bots }), 'utf8')
}

beforeAll(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
})
afterAll(async () => {
  await rm(TMP_ROOT, { force: true, recursive: true })
})

describe('resolveReturnTarget', () => {
  test('按 id / 名字 / role / 别名 / 当前 sessionId 命中，取该 Bot 当前会话', () => {
    writeState({
      'bot-dev': { name: '开发', role: 'developer', aliases: ['dev', '开发Bot'], sessionId: 'sess-dev' },
    })
    const id = createIdentity({ botStatePath: STATE })
    expect(id.resolveReturnTarget('bot-dev')).toEqual({ sessionId: 'sess-dev', botName: '开发', botId: 'bot-dev' })
    expect(id.resolveReturnTarget('开发')).toEqual({ sessionId: 'sess-dev', botName: '开发', botId: 'bot-dev' })
    expect(id.resolveReturnTarget('DEVELOPER')).toEqual({ sessionId: 'sess-dev', botName: '开发', botId: 'bot-dev' })
    expect(id.resolveReturnTarget('dev')).toEqual({ sessionId: 'sess-dev', botName: '开发', botId: 'bot-dev' })
    expect(id.resolveReturnTarget('sess-dev')).toEqual({ sessionId: 'sess-dev', botName: '开发', botId: 'bot-dev' })
  })

  test('未命中但以 session- 开头 → 按字面返回；否则 undefined；空串 undefined；不抛', () => {
    writeState({ 'bot-dev': { name: '开发', sessionId: 'sess-dev' } })
    const id = createIdentity({ botStatePath: STATE })
    expect(id.resolveReturnTarget('session-raw-123')).toEqual({ sessionId: 'session-raw-123' })
    expect(id.resolveReturnTarget('no-such-bot')).toBeUndefined()
    expect(id.resolveReturnTarget('   ')).toBeUndefined()
    expect(() => id.resolveReturnTarget('whatever')).not.toThrow()
  })

  test('state 读不出 → 只认 session- 字面，其余 undefined（fail-open，不抛）', () => {
    const id = createIdentity({ botStatePath: join(TMP_ROOT, 'missing.json') })
    expect(id.resolveReturnTarget('session-abc')).toEqual({ sessionId: 'session-abc' })
    expect(id.resolveReturnTarget('开发')).toBeUndefined()
  })
})

describe('resolveDispatchingBot', () => {
  test('当前会话命中优先；segments 唯一命中才认；多命中/读不出返回 undefined', () => {
    writeState({
      'bot-dev': { name: '开发', sessionId: 'chief-new', segments: [{ sessionId: 'chief-old' }] },
      'bot-design': { name: '设计', sessionId: 'chief-design' },
    })
    const id = createIdentity({ botStatePath: STATE })
    expect(id.resolveDispatchingBot('chief-new')).toEqual({ botId: 'bot-dev', botName: '开发' })
    expect(id.resolveDispatchingBot('chief-old')).toEqual({ botId: 'bot-dev', botName: '开发' })
    expect(id.resolveDispatchingBot('chief-unknown')).toBeUndefined()
    expect(id.resolveDispatchingBot('')).toBeUndefined()
  })

  test('两个 Bot 的 segments 同含一个旧段 → 证据不成立，返回 undefined', () => {
    writeState({
      'bot-a': { sessionId: 'chief-a', segments: [{ sessionId: 'chief-old' }] },
      'bot-b': { sessionId: 'chief-b', segments: [{ sessionId: 'chief-old' }] },
    })
    expect(createIdentity({ botStatePath: STATE }).resolveDispatchingBot('chief-old')).toBeUndefined()
    expect(resolveBotOfSession('chief-old', { botStatePath: STATE })).toBeUndefined()
  })
})

describe('isCurrentBotSession（单轮超时提醒守门）', () => {
  test('只认 bots[*].sessionId 当前会话；旧 segments、其他会话、空串都不算', () => {
    writeState({
      'bot-a': { name: '甲', sessionId: 'current-a', segments: [{ sessionId: 'old-a' }, { sessionId: 'shared-old' }] },
      'bot-b': { name: '乙', sessionId: 'current-b', segments: [{ sessionId: 'old-b' }, { sessionId: 'shared-old' }] },
      'bot-no-session': { name: '无会话', segments: [{ sessionId: 'old-only' }] },
    })
    const id = createIdentity({ botStatePath: STATE })
    expect(id.isCurrentBotSession('current-a')).toBe(true)
    expect(id.isCurrentBotSession('current-b')).toBe(true)
    expect(id.isCurrentBotSession('old-a')).toBe(false)
    expect(id.isCurrentBotSession('old-b')).toBe(false)
    expect(id.isCurrentBotSession('shared-old')).toBe(false)
    expect(id.isCurrentBotSession('old-only')).toBe(false)
    expect(id.isCurrentBotSession('work-session-1')).toBe(false)
    expect(id.isCurrentBotSession('user-plain')).toBe(false)
    expect(id.isCurrentBotSession('')).toBe(false)
    expect(id.isCurrentBotSession('   ')).toBe(false)
  })

  test('状态文件读不出/坏 JSON/形状不对 → 一律 false，不抛', () => {
    const missing = createIdentity({ botStatePath: join(TMP_ROOT, 'missing.json') })
    expect(() => missing.isCurrentBotSession('current-a')).not.toThrow()
    expect(missing.isCurrentBotSession('current-a')).toBe(false)

    const broken = join(TMP_ROOT, 'broken-state.json')
    writeFileSync(broken, '{not json', 'utf8')
    expect(createIdentity({ botStatePath: broken }).isCurrentBotSession('current-a')).toBe(false)

    const wrongShape = join(TMP_ROOT, 'wrong-shape.json')
    writeFileSync(wrongShape, JSON.stringify({ bots: [] }), 'utf8')
    expect(createIdentity({ botStatePath: wrongShape }).isCurrentBotSession('current-a')).toBe(false)
  })
})

describe('resolveReceiptTarget', () => {
  test('空 dispatcherSessionId 且无 bot 字段 → legacy 空目标', () => {
    writeState({})
    expect(createIdentity({ botStatePath: STATE }).resolveReceiptTarget({})).toEqual({
      sessionId: '',
      botKnown: false,
      authoritative: false,
      source: 'legacy',
    })
  })

  test('老账 dispatcherBotId：Bot 存在有当前会话 → 权威 bot-id；Bot 不存在 → 非权威 bot-id（ghost 判据）', () => {
    writeState({ 'bot-dev': { name: '开发', sessionId: 'chief-new' } })
    const id = createIdentity({ botStatePath: STATE })
    expect(id.resolveReceiptTarget({ dispatcherSessionId: 'chief-old', dispatcherBotId: 'bot-dev' })).toEqual({
      sessionId: 'chief-new',
      botId: 'bot-dev',
      botName: '开发',
      botKnown: true,
      authoritative: true,
      source: 'bot-id',
    })
    expect(id.resolveReceiptTarget({ dispatcherSessionId: 'chief-old', dispatcherBotId: 'bot-gone' })).toEqual({
      sessionId: 'chief-old',
      botId: 'bot-gone',
      botKnown: true,
      authoritative: false,
      source: 'bot-id',
    })
  })

  test('核心新字段 dispatcherRef 与老账 dispatcherBotId 两键都能读，且 dispatcherRef 优先', () => {
    writeState({
      'bot-new': { name: '新', sessionId: 'chief-new' },
      'bot-old': { name: '旧', sessionId: 'chief-old' },
    })
    const id = createIdentity({ botStatePath: STATE })
    expect(id.resolveReceiptTarget({ dispatcherSessionId: 'x', dispatcherRef: 'bot-new' }).botId).toBe('bot-new')
    expect(
      id.resolveReceiptTarget({ dispatcherSessionId: 'x', dispatcherRef: 'bot-new', dispatcherBotId: 'bot-old' }).botId,
    ).toBe('bot-new')
  })

  test('无 bot 字段 → 反查 current-session / segments / legacy 三层', () => {
    writeState({
      'bot-dev': { name: '开发', sessionId: 'chief-new', segments: [{ sessionId: 'chief-old' }] },
    })
    const id = createIdentity({ botStatePath: STATE })
    expect(id.resolveReceiptTarget({ dispatcherSessionId: 'chief-new' })).toMatchObject({
      sessionId: 'chief-new',
      botId: 'bot-dev',
      authoritative: true,
      source: 'current-session',
    })
    expect(id.resolveReceiptTarget({ dispatcherSessionId: 'chief-old' })).toMatchObject({
      sessionId: 'chief-new',
      botId: 'bot-dev',
      authoritative: true,
      source: 'segments',
    })
    expect(id.resolveReceiptTarget({ dispatcherSessionId: 'chief-unknown' })).toEqual({
      sessionId: 'chief-unknown',
      botKnown: false,
      authoritative: false,
      source: 'legacy',
    })
  })
})
