// 可选 DSBot 身份子模块的挂载测试：有状态文件才 provide `worksession-identity`，没有就整块不挂。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import { dsbotIdentityAvailable, installDsbotIdentity } from '../src/dsbot'

const TMP_ROOT = uniqueTmpRoot('dsbot-plugin')
const STATE = join(TMP_ROOT, 'state.json')
const BOT_SESSION = 'session-bot-current'
const CALLER = 'session-caller'

class FakeContext {
  readonly services = new Map<string, unknown>()
  readonly plugins: unknown[] = []
  __provide(name: string, value: unknown): void {
    this.services.set(name, value)
  }
  get(name: string): unknown {
    return this.services.get(name)
  }
  plugin(plugin: unknown): unknown {
    this.plugins.push(plugin)
    return new (plugin as new (ctx: unknown) => unknown)(this)
  }
}

beforeAll(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
  writeFileSync(
    STATE,
    JSON.stringify({ bots: { 'bot-dev': { id: 'bot-dev', name: '开发', sessionId: BOT_SESSION } } }),
    'utf8',
  )
})
afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

describe('DSBot 身份子模块可选挂载', () => {
  test('状态文件不存在 → 不挂服务，核心走通用路径', () => {
    expect(dsbotIdentityAvailable({ DSH_BOT_STATE_PATH: join(TMP_ROOT, 'missing.json') })).toBe(false)
    const prev = process.env.DSH_BOT_STATE_PATH
    process.env.DSH_BOT_STATE_PATH = join(TMP_ROOT, 'missing.json')
    try {
      const ctx = new FakeContext()
      expect(installDsbotIdentity(ctx as never)).toBe(false)
      expect(ctx.plugins).toEqual([])
      expect(ctx.get('worksession-identity')).toBeUndefined()
    } finally {
      if (prev === undefined) delete process.env.DSH_BOT_STATE_PATH
      else process.env.DSH_BOT_STATE_PATH = prev
    }
  })

  test('状态文件存在 → provide worksession-identity，四方法可用（含当前 Bot 会话判定）', () => {
    expect(dsbotIdentityAvailable({ DSH_BOT_STATE_PATH: STATE })).toBe(true)
    const prev = process.env.DSH_BOT_STATE_PATH
    process.env.DSH_BOT_STATE_PATH = STATE
    try {
      const ctx = new FakeContext()
      expect(installDsbotIdentity(ctx as never)).toBe(true)
      const svc = ctx.get('worksession-identity') as {
        resolveReturnTarget: (ref: string) => unknown
        resolveDispatchingBot: (sid: string) => unknown
        resolveReceiptTarget: (record: unknown) => { sessionId: string; authoritative: boolean }
        isCurrentBotSession: (sid: string) => boolean
      }
      expect(svc.resolveReturnTarget('开发')).toEqual({ sessionId: BOT_SESSION, botId: 'bot-dev', botName: '开发' })
      expect(svc.resolveDispatchingBot(BOT_SESSION)).toEqual({ botId: 'bot-dev', botName: '开发' })
      expect(svc.resolveReceiptTarget({ dispatcherRef: 'bot-dev' }).sessionId).toBe(BOT_SESSION)
      expect(svc.resolveReceiptTarget({ dispatcherSessionId: CALLER }).sessionId).toBe(CALLER)
      expect(svc.isCurrentBotSession(BOT_SESSION)).toBe(true)
      expect(svc.isCurrentBotSession(CALLER)).toBe(false)
    } finally {
      if (prev === undefined) delete process.env.DSH_BOT_STATE_PATH
      else process.env.DSH_BOT_STATE_PATH = prev
    }
  })
})
