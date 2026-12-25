// 回执投递目标（迁自旧核心 be42e37 test/receipt-target.test.ts 的解析断言）。
//
// 回执「投递/结清/ghost 挂账」的行为留在核心；适配层只负责产出 ReceiptTarget。
// 这里逐例复刻旧实现 resolveDispatcherTarget / resolveReturnTo / resolveBotOfSession 的解析结果，
// 并覆盖：四层降级、权威 vs ghost 判据、老账 dispatcherBotId 兼容、核心新写 dispatcherRef 优先。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import { createIdentity } from '../src/dsbot/identity'
import { resolveBotOfSession } from '../src/bot-state'

const TMP_ROOT = uniqueTmpRoot('receipt-target')

function statePathFor(name: string): string {
  return join(TMP_ROOT, `receipt-target-${name}.state.json`)
}

type BotFixture = {
  name?: string
  role?: string
  aliases?: string[]
  sessionId?: string
  segments?: { sessionId?: string }[]
}

function writeState(path: string, bots: Record<string, BotFixture> | string): void {
  mkdirSync(TMP_ROOT, { recursive: true })
  writeFileSync(path, typeof bots === 'string' ? bots : JSON.stringify({ bots }), 'utf8')
}

beforeAll(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
})
afterAll(async () => {
  await rm(TMP_ROOT, { force: true, recursive: true })
})

describe('解析：回执目标四层与 Bot 反查', () => {
  test('解析：老账 dispatcherBotId 命中 → 投给该 Bot 此刻的会话（source bot-id，权威）', () => {
    const path = statePathFor('resolve-bot-id')
    writeState(path, { 'bot-dev': { name: '开发', sessionId: 'chief-new' } })
    const target = createIdentity({ botStatePath: path }).resolveReceiptTarget({
      dispatcherSessionId: 'chief-old',
      dispatcherBotId: 'bot-dev',
    })
    expect(target).toEqual({
      sessionId: 'chief-new',
      botId: 'bot-dev',
      botName: '开发',
      botKnown: true,
      authoritative: true,
      source: 'bot-id',
    })
    // 该 Bot 已不存在 → 仍认这一单归它（botKnown），但目标退回台账 id、判非权威（ghost 判据）。
    const missing = createIdentity({ botStatePath: path }).resolveReceiptTarget({
      dispatcherSessionId: 'chief-old',
      dispatcherBotId: 'bot-gone',
    })
    expect(missing).toEqual({ sessionId: 'chief-old', botId: 'bot-gone', botKnown: true, authoritative: false, source: 'bot-id' })
  })

  test('解析：核心新字段 dispatcherRef 命中，且两键并存时 dispatcherRef 优先', () => {
    const path = statePathFor('resolve-ref')
    writeState(path, {
      'bot-new': { name: '新', sessionId: 'chief-new' },
      'bot-old': { name: '旧', sessionId: 'chief-old' },
    })
    const onlyRef = createIdentity({ botStatePath: path }).resolveReceiptTarget({
      dispatcherSessionId: 'chief-legacy',
      dispatcherRef: 'bot-new',
    })
    expect(onlyRef).toEqual({
      sessionId: 'chief-new',
      botId: 'bot-new',
      botName: '新',
      botKnown: true,
      authoritative: true,
      source: 'bot-id',
    })
    const both = createIdentity({ botStatePath: path }).resolveReceiptTarget({
      dispatcherSessionId: 'chief-legacy',
      dispatcherRef: 'bot-new',
      dispatcherBotId: 'bot-old',
    })
    expect(both.botId).toBe('bot-new')
    expect(both.sessionId).toBe('chief-new')
  })

  test('解析：无 bot 字段时反查当前会话（source current-session）', () => {
    const path = statePathFor('resolve-current')
    writeState(path, { 'bot-design': { name: '设计', sessionId: 'chief-1' } })
    const target = createIdentity({ botStatePath: path }).resolveReceiptTarget({ dispatcherSessionId: 'chief-1' })
    expect(target).toEqual({
      sessionId: 'chief-1',
      botId: 'bot-design',
      botName: '设计',
      botKnown: true,
      authoritative: true,
      source: 'current-session',
    })
  })

  test('解析：历史段唯一命中才认（source segments）；两个 Bot 同时命中 → legacy', () => {
    const path = statePathFor('resolve-segments')
    writeState(path, {
      'bot-dev': { name: '开发', sessionId: 'chief-new', segments: [{ sessionId: 'chief-old' }] },
      'bot-design': { name: '设计', sessionId: 'chief-design', segments: [{ sessionId: 'chief-other' }] },
    })
    const target = createIdentity({ botStatePath: path }).resolveReceiptTarget({ dispatcherSessionId: 'chief-old' })
    expect(target.source).toBe('segments')
    expect(target.sessionId).toBe('chief-new')
    expect(target.botId).toBe('bot-dev')
    expect(target.authoritative).toBe(true)

    const shared = statePathFor('resolve-segments-shared')
    writeState(shared, {
      'bot-a': { sessionId: 'chief-a', segments: [{ sessionId: 'chief-old' }] },
      'bot-b': { sessionId: 'chief-b', segments: [{ sessionId: 'chief-old' }] },
    })
    const ambiguous = createIdentity({ botStatePath: shared }).resolveReceiptTarget({ dispatcherSessionId: 'chief-old' })
    expect(ambiguous).toEqual({ sessionId: 'chief-old', botKnown: false, authoritative: false, source: 'legacy' })
    expect(resolveBotOfSession('chief-old', { botStatePath: shared })).toBeUndefined()
  })

  test('解析：state 读不出 / 坏 JSON / bots 不是对象 → 一律 legacy，不抛（fail-open）', () => {
    const missingPath = statePathFor('resolve-missing')
    const brokenPath = statePathFor('resolve-broken')
    writeState(brokenPath, '{not json')
    const shapePath = statePathFor('resolve-shape')
    writeState(shapePath, JSON.stringify({ bots: ['nope'] }))
    for (const path of [missingPath, brokenPath, shapePath]) {
      const target = createIdentity({ botStatePath: path }).resolveReceiptTarget({ dispatcherSessionId: 'chief-1' })
      expect(target).toEqual({ sessionId: 'chief-1', botKnown: false, authoritative: false, source: 'legacy' })
    }
  })

  test('解析：resolveReturnTarget 命中 Bot 时带 botId；按名字命中取该 Bot 当前会话', () => {
    const path = statePathFor('resolve-return-to')
    writeState(path, { 'bot-design': { name: '设计', sessionId: 'chief-design' } })
    const resolved = createIdentity({ botStatePath: path }).resolveReturnTarget('设计')
    expect(resolved?.sessionId).toBe('chief-design')
    expect(resolved?.botId).toBe('bot-design')
    expect(resolved?.botName).toBe('设计')
  })
})

describe('权威 vs ghost 判据（target 形状决定核心投递/结清/挂账）', () => {
  test('权威：目标恰为该 Bot 此刻当前会话 → authoritative=true（核心据此结清）', () => {
    const path = statePathFor('auth-current')
    writeState(path, { 'bot-a': { name: '设计', sessionId: 'chief-1' } })
    const hitBot = createIdentity({ botStatePath: path }).resolveReceiptTarget({ dispatcherSessionId: 'chief-1', dispatcherBotId: 'bot-a' })
    expect(hitBot.authoritative).toBe(true)
    const hitCurrent = createIdentity({ botStatePath: path }).resolveReceiptTarget({ dispatcherSessionId: 'chief-1' })
    expect(hitCurrent.authoritative).toBe(true)
  })

  test('ghost：派单期 Bot 已不存在 → botKnown=true 但 authoritative=false（核心记 delivered-to-ghost、账仍 pending）', () => {
    const path = statePathFor('auth-ghost')
    writeState(path, { 'bot-other': { name: '治理', sessionId: 'chief-other' } })
    const ghost = createIdentity({ botStatePath: path }).resolveReceiptTarget({
      dispatcherSessionId: 'chief-1',
      dispatcherBotId: 'bot-gone',
    })
    expect(ghost.sessionId).toBe('chief-1')
    expect(ghost.botKnown).toBe(true)
    expect(ghost.authoritative).toBe(false)
    expect(ghost.source).toBe('bot-id')
  })

  test('老账回归：无 bot 字段且反查不命中 → legacy 目标，非权威', () => {
    const path = statePathFor('auth-legacy')
    writeState(path, { 'bot-other': { name: '治理', sessionId: 'chief-other' } })
    const legacy = createIdentity({ botStatePath: path }).resolveReceiptTarget({ dispatcherSessionId: 'chief-1' })
    expect(legacy).toEqual({ sessionId: 'chief-1', botKnown: false, authoritative: false, source: 'legacy' })
  })

  test('returnTo 兜底解析：Bot 名解析到该 Bot 当前会话（核心按权威处理）', () => {
    const path = statePathFor('auth-return-to')
    writeState(path, { 'bot-design': { name: '设计', sessionId: 'chief-design' } })
    const resolved = createIdentity({ botStatePath: path }).resolveReturnTarget('设计')
    expect(resolved).toEqual({ sessionId: 'chief-design', botName: '设计', botId: 'bot-design' })
  })
})
