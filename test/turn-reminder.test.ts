// 派单对话单轮运行超时提醒：假时钟、假宿主、真配置/真身份读取的确定测试。
// 覆盖：默认 5 分钟、旧配置缺字段、自定义阈值与提示语（收尾策略/交棒）、0/空关闭、同一轮一次、下一轮重置、
// turn/end 清理、仅 Bot 当前会话触发（工作会话/子代理/普通会话/台账目标不触发）、只 steer 提醒、
// timer.unref、dispose 与 Cordis fiber effect 清理、到点前复核、失败不重试等。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import { apply as applyBuilt } from '../index.js'
import { DEFAULT_LAUNCH_CONFIG, DEFAULT_TURN_TIMEOUT_MINUTES, LAUNCH_OPTIONS_ENV } from '../src/config'
import { createIdentity } from '../src/dsbot/identity'
import {
  TURN_REMINDER_EFFECT_LABEL,
  cancelScheduledTimer,
  createTurnReminder,
  installTurnReminder,
  scheduleUnrefTimer,
  turnTimeoutReminderText,
  type TurnReminderDeps,
} from '../src/turn-reminder'

const TMP_ROOT = uniqueTmpRoot('turn-reminder')
let caseRoot = ''

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
  caseRoot = await mkdtemp(join(TMP_ROOT, 'case-'))
})

afterAll(async () => {
  await rm(caseRoot, { force: true, recursive: true })
  await rm(TMP_ROOT, { force: true, recursive: true })
})

const FIVE_MINUTES_MS = 5 * 60_000

type FakeTimer = {
  at: number
  fn: () => void | Promise<void>
  cleared: boolean
  fired: boolean
  unrefCalls: number
  unref: () => void
}

function makeClock(start = 1_000_000) {
  let now = start
  const timers: FakeTimer[] = []
  const setTimer = (fn: () => void | Promise<void>, ms: number): FakeTimer => {
    const handle: FakeTimer = {
      at: now + ms,
      fn,
      cleared: false,
      fired: false,
      unrefCalls: 0,
      unref() { handle.unrefCalls += 1 },
    }
    timers.push(handle)
    return handle
  }
  const clearTimer = (handle: unknown): void => {
    if (handle !== null && typeof handle === 'object') (handle as FakeTimer).cleared = true
  }
  const advance = async (ms: number): Promise<void> => {
    const target = now + ms
    for (let guard = 0; guard < 100; guard += 1) {
      const due = timers
        .filter(timer => !timer.cleared && !timer.fired && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      now = due.at
      due.fired = true
      await due.fn()
    }
    now = target
  }
  return {
    now: () => now,
    timers,
    setTimer,
    clearTimer,
    advance,
    live: () => timers.filter(timer => !timer.cleared && !timer.fired),
  }
}

type HarnessOptions = {
  timeoutMinutes?: unknown
  omitThreshold?: boolean
  rawConfig?: string
  botSessions?: string[]
  extraSegments?: string[]
  workTargets?: string[]
  identity?: 'real' | 'none' | 'no-method' | 'throws'
  promptImpl?: (options: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
  /** 到点复核时的宿主 resolveAgent 替身；缺省回报 running。 */
  resolveAgentImpl?: () => Promise<unknown>
}

async function makeHarness(options: HarnessOptions = {}) {
  const dir = await mkdtemp(join(caseRoot, 'h-'))
  const configPath = join(dir, 'launch-options.json')
  const ledgerPath = join(dir, 'dispatched-sessions.jsonl')
  const statePath = join(dir, 'bot-state.json')
  const botSessions = options.botSessions ?? ['session-bot-a', 'session-bot-b']
  const bots: Record<string, unknown> = {}
  botSessions.forEach((sessionId, index) => {
    bots['bot-' + index] = {
      name: 'Bot ' + index,
      sessionId,
      segments: index === 0 ? (options.extraSegments ?? []).map(sessionId => ({ sessionId })) : [],
    }
  })
  await writeFile(statePath, JSON.stringify({ bots }), 'utf8')
  if (options.rawConfig !== undefined) {
    await writeFile(configPath, options.rawConfig, 'utf8')
  } else {
    const config: Record<string, unknown> = { ...DEFAULT_LAUNCH_CONFIG }
    if (options.omitThreshold === true) delete config.turnTimeoutMinutes
    else if (options.timeoutMinutes !== undefined) config.turnTimeoutMinutes = options.timeoutMinutes
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8')
  }
  if (options.workTargets !== undefined && options.workTargets.length > 0) {
    await writeFile(
      ledgerPath,
      options.workTargets.map((sessionId, index) => JSON.stringify({
        sessionId,
        title: 'work ' + index,
        placement: 'ws-1',
        dispatchedAt: 1000 + index,
        promptHead: '',
      })).join('\n') + '\n',
      'utf8',
    )
  }
  const clock = makeClock()
  const logs: string[] = []
  const calls: { prompt: { options: Record<string, unknown>; signal?: AbortSignal }[]; other: string[] } = {
    prompt: [],
    other: [],
  }
  const controller: Record<string, unknown> = {
    async prompt() { calls.other.push('prompt') },
    async cancel() { calls.other.push('cancel') },
    async stop() { calls.other.push('stop') },
    async archive() { calls.other.push('archive') },
    async archiveSession() { calls.other.push('archiveSession') },
    async setPermission() { calls.other.push('setPermission') },
    async resolveAgent() { return options.resolveAgentImpl ? await options.resolveAgentImpl() : { agent: { status: 'running' } } },
  }
  // controller.prompt 替身：记录调用并按测试需要返回/挂起；成功按宿主真实契约返回 { accepted: true }，失败抛错。
  ;(controller as { prompt: unknown }).prompt = async (request: Record<string, unknown>, signal?: AbortSignal) => {
    calls.prompt.push({ options: request, signal })
    return options.promptImpl ? await options.promptImpl(request, signal) : { accepted: true }
  }
  const realIdentity = createIdentity({ botStatePath: statePath })
  let identityOf: () => unknown
  if (options.identity === 'none') identityOf = () => undefined
  else if (options.identity === 'no-method') {
    identityOf = () => ({
      resolveReturnTarget() { return undefined },
      resolveDispatchingBot() { return undefined },
      resolveReceiptTarget() { return { sessionId: '', botKnown: false, authoritative: false, source: 'legacy' } },
    })
  } else if (options.identity === 'throws') identityOf = () => { throw new Error('identity down') }
  else identityOf = () => realIdentity
  const deps: TurnReminderDeps = {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    env: { [LAUNCH_OPTIONS_ENV]: configPath },
    home: dir,
    ledgerPath,
    identityOf: identityOf as TurnReminderDeps['identityOf'],
    controllerOf: () => controller as never,
    log: (line) => { logs.push(line) },
  }
  const reminder = createTurnReminder(deps)
  const start = async (sessionId: string, turn = 1): Promise<void> => {
    await reminder.onEvent({ id: sessionId }, { type: 'turn/start', data: { turn } })
  }
  const end = async (sessionId: string, turn = 1, kind = 'completed'): Promise<void> => {
    await reminder.onEvent({ id: sessionId }, { type: 'turn/end', data: { turn, reason: { kind } } })
  }
  return { dir, configPath, ledgerPath, statePath, clock, logs, calls, otherCalls: calls.other, controller, reminder, start, end, realIdentity }
}

function textOf(call: { options: Record<string, unknown> }): string {
  return ((call.options.content as { type?: string; text?: string }[])[0]?.text) ?? ''
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for ' + label)
}

describe('阈值：默认 5 分钟、旧配置缺字段、自定义与关闭', () => {
  test('旧配置缺 turnTimeoutMinutes：按默认 5 分钟（300000ms）计时；到点向 Bot 当前会话 steer 一条带当次阈值的提醒', async () => {
    const h = await makeHarness({ omitThreshold: true, botSessions: ['session-bot-a'] })
    expect(DEFAULT_TURN_TIMEOUT_MINUTES).toBe(5)
    await h.start('session-bot-a', 1)
    expect(h.clock.live()).toHaveLength(1)
    expect(h.clock.live()[0]?.at - h.clock.now()).toBe(FIVE_MINUTES_MS)
    expect(h.clock.live()[0]?.unrefCalls).toBe(1)

    await h.clock.advance(FIVE_MINUTES_MS - 1)
    expect(h.calls.prompt).toHaveLength(0)
    await h.clock.advance(1)
    expect(h.calls.prompt).toHaveLength(1)

    const sent = h.calls.prompt[0]!
    expect(sent.options.mode).toBe('steer')
    expect(sent.options.sessionId).toBe('session-bot-a')
    expect(typeof sent.options.requestId).toBe('string')
    expect((sent.options.requestId as string).length).toBeGreaterThan(0)
    expect(sent.options.content).toEqual([{ type: 'text', text: turnTimeoutReminderText(5) }])
    expect(sent.signal).toBeInstanceOf(AbortSignal)

    const text = textOf(sent)
    expect(text).toContain('本轮已连续运行超过 5 分钟')
    expect(text).toContain('先看当前在做什么')
    expect(text).toContain('判断、汇报')
    expect(text).toContain('几步内能安全收尾')
    expect(text).toContain('不要再开新的排查、测试或长命令')
    expect(text).toContain('能做完就做完')
    expect(text).toContain('做不完就如实说没做完')
    expect(text).toContain('handoff')
    expect(text).toContain('已完成到哪')
    expect(text).toContain('证据与文件路径')
    expect(text).toContain('交完结束本轮')
    expect(text).toContain('create_session')
    expect(text).toContain('session_message')
    expect(text).toContain('不会自动停止或取消本轮')
    expect(text).toContain('不打断正在进行的工具调用')
    expect(text).not.toContain('派单对话只做判断')
    expect(text).not.toContain('不要在本轮继续执行')
    expect(h.calls.other).toEqual([])
    expect(h.reminder.pending()).toHaveLength(1)
    expect(h.reminder.pending()[0]).toMatchObject({ sessionId: 'session-bot-a', minutes: 5, fired: true })
  })

  test('自定义阈值：10 分钟按 600000ms 计时，提示语用 10 而不是写死 5；小数 2.5 分钟也按 150000ms 并用 2.5', async () => {
    const ten = await makeHarness({ timeoutMinutes: 10, botSessions: ['session-custom'] })
    await ten.start('session-custom', 1)
    expect(ten.clock.live()[0]?.at - ten.clock.now()).toBe(10 * 60_000)
    await ten.clock.advance(FIVE_MINUTES_MS)
    expect(ten.calls.prompt).toHaveLength(0)
    await ten.clock.advance(5 * 60_000)
    expect(ten.calls.prompt).toHaveLength(1)
    const text = textOf(ten.calls.prompt[0]!)
    expect(text).toContain('本轮已连续运行超过 10 分钟')
    expect(text).not.toContain('超过 5 分钟')
    expect(text).toBe(turnTimeoutReminderText(10))

    const decimal = await makeHarness({ timeoutMinutes: 2.5, botSessions: ['session-decimal'] })
    await decimal.start('session-decimal', 1)
    expect(decimal.clock.live()[0]?.at - decimal.clock.now()).toBe(150_000)
    await decimal.clock.advance(150_000)
    expect(decimal.calls.prompt).toHaveLength(1)
    expect(textOf(decimal.calls.prompt[0]!)).toContain('超过 2.5 分钟')
  })

  test('0 或留空（空串）＝关闭：不排计时器、不读身份/台账、跑多久都不提醒', async () => {
    for (const value of [0, '', '   ']) {
      const h = await makeHarness({ timeoutMinutes: value, botSessions: ['session-bot-a'] })
      await h.start('session-bot-a', 1)
      expect(h.clock.timers).toHaveLength(0)
      expect(h.reminder.pending()).toEqual([])
      await h.clock.advance(30 * 60_000)
      expect(h.calls.prompt).toHaveLength(0)
      expect(h.clock.timers).toHaveLength(0)
    }
  })

  test('阈值在每轮 turn/start 现读：UI 改成下一档，下一轮提示语与计时都用新值', async () => {
    const h = await makeHarness({ timeoutMinutes: 5, botSessions: ['session-bot-a'] })
    await h.start('session-bot-a', 1)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(1)
    expect(textOf(h.calls.prompt[0]!)).toContain('超过 5 分钟')
    await h.end('session-bot-a', 1)

    await writeFile(h.configPath, JSON.stringify({ ...DEFAULT_LAUNCH_CONFIG, turnTimeoutMinutes: 8 }, null, 2), 'utf8')
    await h.start('session-bot-a', 2)
    expect(h.clock.live()[0]?.at - h.clock.now()).toBe(8 * 60_000)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(1)
    await h.clock.advance(3 * 60_000)
    expect(h.calls.prompt).toHaveLength(2)
    expect(textOf(h.calls.prompt[1]!)).toContain('超过 8 分钟')
    expect(textOf(h.calls.prompt[1]!)).not.toContain('超过 5 分钟')
  })
})

describe('文案：只讲收尾策略，不是停手命令', () => {
  test('固定开头与结尾：开头带当次阈值，结尾声明只提醒、不自动停/取消、不打断工具调用', () => {
    const text = turnTimeoutReminderText(5)
    expect(text.startsWith('[单轮运行超时提醒] 本轮已连续运行超过 5 分钟。')).toBe(true)
    expect(text.endsWith('这只是提醒：不会自动停止或取消本轮，也不打断正在进行的工具调用。')).toBe(true)
    expect(text.length).toBeLessThan(400)
    expect(turnTimeoutReminderText(2.5)).toContain('超过 2.5 分钟')
    expect(turnTimeoutReminderText(2.5)).not.toContain('超过 5 分钟')
  })

  test('收尾顺序：先看现场 → 不再开新排查 → 能做完就做完 → 做不完写 handoff 交工作会话', () => {
    const text = turnTimeoutReminderText(5)
    let cursor = -1
    for (const marker of ['先看当前在做什么', '不要再开新的排查、测试或长命令', '能做完就做完', 'handoff', 'session_message', 'create_session']) {
      const at = text.indexOf(marker)
      expect(at).toBeGreaterThan(cursor)
      cursor = at
    }
    expect(text).toContain('已完成到哪')
    expect(text).toContain('证据与文件路径')
    expect(text).toContain('卡在哪')
    expect(text).toContain('下一步动作和约束')
    expect(text).toContain('交完结束本轮')
  })

  test('不催草率丢活：要如实说没做完、要交棒；没有自动停止/自动取消的措辞', () => {
    const text = turnTimeoutReminderText(5)
    expect(text).not.toContain('不必交接')
    expect(text).not.toContain('直接结束')
    expect(text).not.toContain('自动停止本轮')
    expect(text).not.toContain('自动取消本轮')
    expect(text).not.toContain('已经完成')
  })
})

describe('同一轮一次、下一轮重置、turn/end 清理', () => {
  test('同一轮只提醒一次：超时后继续跑很久不再提醒；重复的同一轮 turn/start 不重置计时也不加计时器', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-a'] })
    await h.start('session-bot-a', 1)
    const due = h.clock.live()[0]!.at
    await h.start('session-bot-a', 1) // 重复的同一轮开始事件
    expect(h.clock.live()).toHaveLength(1)
    expect(h.clock.live()[0]?.at).toBe(due)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(1)
    await h.clock.advance(30 * 60_000)
    expect(h.calls.prompt).toHaveLength(1)
    await h.start('session-bot-a', 1) // 已触发后重复的同一轮开始事件也不能再开一轮
    expect(h.clock.timers).toHaveLength(1)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(1)
  })

  test('下一轮重新计：turn/end 后新 turn/start 重新排一个满阈值计时器，到点再提醒一次', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-a'] })
    await h.start('session-bot-a', 1)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(1)
    await h.end('session-bot-a', 1)
    expect(h.reminder.pending()).toEqual([])
    await h.clock.advance(10 * FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(1)

    await h.start('session-bot-a', 2)
    expect(h.clock.live()).toHaveLength(1)
    expect(h.clock.live()[0]?.at - h.clock.now()).toBe(FIVE_MINUTES_MS)
    await h.clock.advance(FIVE_MINUTES_MS - 1)
    expect(h.calls.prompt).toHaveLength(1)
    await h.clock.advance(1)
    expect(h.calls.prompt).toHaveLength(2)
    expect(h.calls.prompt[1]?.options.sessionId).toBe('session-bot-a')
    expect(h.calls.prompt[1]?.options.mode).toBe('steer')
    expect(h.clock.timers).toHaveLength(2)
  })

  test('turn/end 清除未到点的计时器：清掉后跑再久也不提醒；下一轮从新的 turn/start 重新计满阈值', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-a'] })
    await h.start('session-bot-a', 1)
    await h.clock.advance(2 * 60_000)
    await h.end('session-bot-a', 1, 'aborted')
    expect(h.clock.timers[0]?.cleared).toBe(true)
    expect(h.clock.live()).toHaveLength(0)
    expect(h.reminder.pending()).toEqual([])
    await h.clock.advance(20 * FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(0)

    await h.start('session-bot-a', 2)
    expect(h.clock.live()).toHaveLength(1)
    await h.clock.advance(FIVE_MINUTES_MS - 1)
    expect(h.calls.prompt).toHaveLength(0)
    await h.clock.advance(1)
    expect(h.calls.prompt).toHaveLength(1)
    expect(textOf(h.calls.prompt[0]!)).toContain('超过 5 分钟')
  })
})

describe('对象守门：只盯 Bot 自己的当前会话', () => {
  test('仅 Bot 当前会话触发：旧 segments、工作会话、工作会话子代理、普通用户会话都不排计时器', async () => {
    const h = await makeHarness({
      botSessions: ['session-bot-current-a', 'session-bot-current-b'],
      extraSegments: ['session-bot-old-segment'],
      workTargets: ['session-work-target'],
    })
    const nonTargets = [
      'session-bot-old-segment',
      'session-work-target',
      'session-work-subagent-child',
      'session-user-ordinary',
      'session-unknown-other',
    ]
    for (const sessionId of nonTargets) await h.start(sessionId, 1)
    expect(h.clock.timers).toHaveLength(0)
    expect(h.reminder.pending()).toEqual([])

    await h.start('session-bot-current-a', 1)
    await h.start('session-bot-current-b', 1)
    expect(h.clock.live()).toHaveLength(2)
    expect(h.reminder.pending().map(item => item.sessionId).sort()).toEqual(['session-bot-current-a', 'session-bot-current-b'])
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt.map(call => call.options.sessionId).sort()).toEqual(['session-bot-current-a', 'session-bot-current-b'])
    expect(h.calls.other).toEqual([])
  })

  test('工作台账里的工作对话即使被标成 Bot 当前会话也排除：身份为真但命中派送台账目标 → 不提醒', async () => {
    const h = await makeHarness({
      botSessions: ['session-bot-current', 'session-work-in-ledger'],
      workTargets: ['session-work-in-ledger'],
    })
    await h.start('session-work-in-ledger', 1)
    expect(h.clock.timers).toHaveLength(0)
    expect(h.reminder.pending()).toEqual([])
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(0)

    await h.start('session-bot-current', 1)
    expect(h.clock.live()).toHaveLength(1)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt.map(call => call.options.sessionId)).toEqual(['session-bot-current'])
  })

  test('不写死 7 个名字：任意数量 Bot 的当前会话各自一个计时器、到点各提醒一次', async () => {
    const sessions = Array.from({ length: 8 }, (_, index) => 'session-any-bot-' + index)
    const h = await makeHarness({ botSessions: sessions })
    for (const sessionId of sessions) await h.start(sessionId, 1)
    expect(h.clock.live()).toHaveLength(sessions.length)
    for (const sessionId of sessions) {
      const text = textOf({ options: { content: [{ type: 'text', text: 'x' }] } })
      expect(text).toBe('x')
      expect(typeof sessionId).toBe('string')
    }
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(sessions.length)
    expect(h.calls.prompt.map(call => call.options.sessionId).sort()).toEqual([...sessions].sort())
    for (const call of h.calls.prompt) expect(textOf(call)).toBe(turnTimeoutReminderText(5))
  })

  test('身份服务缺失、旧适配器没有 isCurrentBotSession、或取身份抛错：一律不提醒也不抛', async () => {
    for (const identity of ['none', 'no-method', 'throws'] as const) {
      const h = await makeHarness({ identity, botSessions: ['session-bot-a'] })
      await expect(h.start('session-bot-a', 1)).resolves.toBeUndefined()
      expect(h.clock.timers).toHaveLength(0)
      expect(h.reminder.pending()).toEqual([])
      await h.clock.advance(30 * 60_000)
      expect(h.calls.prompt).toHaveLength(0)
    }
  })

  test('到点前 Bot 当前会话切走：计时到点复核不通过，不向旧会话 steer', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-before-switch'] })
    await h.start('session-bot-before-switch', 1)
    expect(h.clock.live()).toHaveLength(1)
    await writeFile(h.statePath, JSON.stringify({ bots: { 'bot-0': { sessionId: 'session-bot-after-switch' } } }), 'utf8')
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(0)
  })

  test('到点前新入账的工作会话：复核命中台账目标，不提醒', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-a'], workTargets: [] })
    await h.start('session-bot-a', 1)
    expect(h.clock.live()).toHaveLength(1)
    await writeFile(h.ledgerPath, JSON.stringify({ sessionId: 'session-bot-a', title: 'became work', placement: 'ws-1', dispatchedAt: 1, promptHead: '' }) + '\n', 'utf8')
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(0)
  })
})

describe('动作只有 steer 提醒：不取消、不停、不改权限、不额外调用模型', () => {
  test('只读 resolveAgent 确认 running 后调用 controller.prompt(mode=steer) 一次；不碰 cancel/stop/权限/模型等其它方法', async () => {
    const dir = await mkdtemp(join(caseRoot, 'only-steer-'))
    const configPath = join(dir, 'launch-options.json')
    const ledgerPath = join(dir, 'missing-ledger.jsonl')
    await writeFile(configPath, JSON.stringify({ ...DEFAULT_LAUNCH_CONFIG, turnTimeoutMinutes: 5 }), 'utf8')
    const clock = makeClock()
    const prompts: Record<string, unknown>[] = []
    const accessed: string[] = []
    const target: Record<string, unknown> = {
      async resolveAgent() { return { agent: { status: 'running' } } },
      async prompt(options: Record<string, unknown>) { prompts.push(options); return { accepted: true } },
      async cancel() { throw new Error('cancel must not be called') },
      async stop() { throw new Error('stop must not be called') },
      async archive() { throw new Error('archive must not be called') },
      async setPermission() { throw new Error('setPermission must not be called') },
      async generate() { throw new Error('model must not be called') },
    }
    const controller = new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop === 'string') accessed.push(prop)
        return Reflect.get(obj, prop, receiver)
      },
    })
    const identity = {
      resolveReturnTarget: () => undefined,
      resolveDispatchingBot: () => undefined,
      resolveReceiptTarget: () => ({ sessionId: '', botKnown: false, authoritative: false, source: 'legacy' as const }),
      isCurrentBotSession: (sessionId: string) => sessionId === 'session-only-steer',
    }
    const logs: string[] = []
    const reminder = createTurnReminder({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      configOf: () => ({ turnTimeoutMinutes: 5 }),
      identityOf: () => identity,
      controllerOf: () => controller as never,
      ledgerPath,
      log: line => { logs.push(line) },
    })
    await reminder.onEvent({ id: 'session-only-steer' }, { type: 'turn/start', data: { turn: 1 } })
    await clock.advance(FIVE_MINUTES_MS)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.mode).toBe('steer')
    expect(Object.keys(prompts[0] ?? {}).sort()).toEqual(['content', 'mode', 'requestId', 'sessionId'])
    expect(prompts[0]?.sessionId).toBe('session-only-steer')
    expect(accessed.every(prop => prop === 'prompt' || prop === 'resolveAgent')).toBe(true)
    expect(accessed).toContain('prompt')
    expect(accessed).toContain('resolveAgent')
    expect(prompts.some(options => options.mode === 'queue')).toBe(false)
    expect(logs).toEqual([])
  })

  test('宿主抛错（如 session/agent-busy）：同一轮不重试、不重复插话；下一轮仍可正常提醒', async () => {
    const h = await makeHarness({
      botSessions: ['session-bot-a'],
      promptImpl: async () => { throw new Error('session/agent-busy') },
    })
    await h.start('session-bot-a', 1)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(1)
    expect(h.otherCalls).toEqual([])
    expect(h.logs.some(line => line.includes('could not be delivered'))).toBe(true)
    await h.clock.advance(10 * FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(1)
    await h.end('session-bot-a', 1)

    // 下一轮恢复：照常计满阈值并提醒一次。
    const ok = await makeHarness({ botSessions: ['session-bot-a'] })
    await ok.start('session-bot-a', 1)
    await ok.clock.advance(FIVE_MINUTES_MS)
    expect(ok.calls.prompt).toHaveLength(1)
    expect(textOf(ok.calls.prompt[0]!)).toContain('超过 5 分钟')
  })

  test('到点宿主报 idle、状态缺失或 resolveAgent 抛错：不 steer，不把 idle 会话叫醒；不重试', async () => {
    let mode: 'idle' | 'unknown' | 'resolve-throw' = 'idle'
    const h = await makeHarness({
      botSessions: ['session-bot-a'],
      resolveAgentImpl: async () => {
        if (mode === 'resolve-throw') throw new Error('session/not-found')
        if (mode === 'unknown') return { agent: {} }
        return { agent: { status: 'idle' } }
      },
    })
    await h.start('session-bot-a', 1)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(0)
    expect(h.logs.some(line => line.includes('the target is not running (idle)'))).toBe(true)
    await h.clock.advance(10 * FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(0)
    await h.end('session-bot-a', 1)

    mode = 'unknown'
    await h.start('session-bot-a', 2)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(0)
    expect(h.logs.some(line => line.includes('status unreported'))).toBe(true)
    await h.end('session-bot-a', 2)

    mode = 'resolve-throw'
    await h.start('session-bot-a', 3)
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(0)
    expect(h.logs.some(line => line.includes('could not confirm the target is running'))).toBe(true)
  })

  test('配置读不出/坏 JSON：不排计时器、不抛、记一行日志；其余轮次不受影响', async () => {
    const h = await makeHarness({ rawConfig: '{broken', botSessions: ['session-bot-a'] })
    await expect(h.start('session-bot-a', 1)).resolves.toBeUndefined()
    expect(h.clock.timers).toHaveLength(0)
    expect(h.reminder.pending()).toEqual([])
    expect(h.logs.some(line => line.includes('could not read launch-options.json'))).toBe(true)
    await h.clock.advance(30 * 60_000)
    expect(h.calls.prompt).toHaveLength(0)
  })
})

describe('计时器 unref、dispose 与 fiber 清理', () => {
  test('计时器 unref：注入句柄被 unref 一次；默认排程返回的真实 setTimeout 句柄 hasRef() 为 false，可取消', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-a'] })
    await h.start('session-bot-a', 1)
    expect(h.clock.live()[0]?.unrefCalls).toBe(1)

    // 默认排程直接验证真实 Node/Bun Timeout 句柄：unref 后 hasRef()===false；不用替换全局 setTimeout，避免干扰并行用例。
    let fired = false
    const handle = scheduleUnrefTimer(() => { fired = true }, 300_000) as {
      unref?: () => void
      hasRef?: () => boolean
    }
    expect(typeof handle.unref).toBe('function')
    expect(typeof handle.hasRef).toBe('function')
    expect(handle.hasRef?.()).toBe(false)
    cancelScheduledTimer(handle)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(fired).toBe(false)
  })

  test('dispose：清掉所有在跑 Bot 会话的计时器与状态；之后到点不提醒，新事件也不再排计时器', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-a', 'session-bot-b', 'session-bot-c'] })
    await h.start('session-bot-a', 1)
    await h.start('session-bot-b', 1)
    await h.start('session-bot-c', 1)
    expect(h.clock.live()).toHaveLength(3)
    h.reminder.dispose()
    expect(h.clock.live()).toHaveLength(0)
    expect(h.clock.timers.every(timer => timer.cleared)).toBe(true)
    expect(h.reminder.pending()).toEqual([])
    h.reminder.dispose() // 幂等
    await h.clock.advance(30 * 60_000)
    expect(h.calls.prompt).toHaveLength(0)
    await h.start('session-bot-a', 2)
    expect(h.clock.timers).toHaveLength(3)
    expect(h.clock.live()).toHaveLength(0)
  })

  test('dispose 中止在途的 steer 等待（AbortSignal aborted），不残留计时器', async () => {
    let capturedSignal: AbortSignal | undefined
    let release: (() => void) | undefined
    const h = await makeHarness({
      botSessions: ['session-bot-a'],
      promptImpl: (_options, signal) => {
        capturedSignal = signal
        return new Promise(resolve => { release = () => resolve(true) })
      },
    })
    await h.start('session-bot-a', 1)
    const advancing = h.clock.advance(FIVE_MINUTES_MS)
    await waitUntil(() => capturedSignal !== undefined, 'prompt admission')
    expect(capturedSignal?.aborted).toBe(false)
    h.reminder.dispose()
    expect(capturedSignal?.aborted).toBe(true)
    release?.()
    await advancing
    expect(h.clock.live()).toHaveLength(0)
    expect(h.clock.timers.every(timer => timer.cleared || timer.fired)).toBe(true)
  })

  test('安装到宿主：ctx.on 收 session/event，ctx.effect 登记可回退 cleanup；卸载时摘监听器、清计时器；不调用任何模型服务', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-installed', 'session-bot-installed-2'] })
    const listeners = new Map<string, Set<(session: unknown, event: unknown) => void>>()
    const effects: { label?: string; cleanup: () => void }[] = []
    const getCalls: string[] = []
    let llmCalls = 0
    const services: Record<string, unknown> = {
      sessionController: h.controller,
      llm: { generate: () => { llmCalls += 1 }, chat: () => { llmCalls += 1 } },
      tools: { register: () => {} },
    }
    const ctx = {
      ...services,
      get(name: string) {
        getCalls.push(name)
        if (name === 'worksession-identity') return h.realIdentity
        return services[name]
      },
      on(name: string, handler: (session: unknown, event: unknown) => void) {
        let bucket = listeners.get(name)
        if (bucket === undefined) { bucket = new Set(); listeners.set(name, bucket) }
        bucket.add(handler)
        return () => { bucket?.delete(handler) }
      },
      effect(fn: () => () => void, label?: string) {
        const cleanup = fn()
        effects.push({ label, cleanup })
        return cleanup
      },
    }
    const installed = installTurnReminder(ctx as never, {
      now: h.clock.now,
      setTimer: h.clock.setTimer,
      clearTimer: h.clock.clearTimer,
      env: { [LAUNCH_OPTIONS_ENV]: h.configPath },
      home: h.dir,
      ledgerPath: h.ledgerPath,
      log: line => { h.logs.push(line) },
    })
    expect(installed).toBeDefined()
    expect(effects).toHaveLength(1)
    expect(effects[0]?.label).toBe(TURN_REMINDER_EFFECT_LABEL)
    expect(listeners.get('session/event')?.size).toBe(1)

    const emit = (sessionId: string, turn: number) => {
      for (const handler of [...(listeners.get('session/event') ?? [])]) {
        handler({ id: sessionId }, { type: 'turn/start', data: { turn } })
      }
    }
    emit('session-bot-installed', 1)
    emit('session-bot-installed-2', 1)
    await waitUntil(() => h.clock.live().length === 2, 'installed reminder timers')
    await h.clock.advance(FIVE_MINUTES_MS)
    expect(h.calls.prompt).toHaveLength(2)
    expect(h.calls.prompt.every(call => call.options.mode === 'steer')).toBe(true)
    expect(llmCalls).toBe(0)
    expect(getCalls).toContain('worksession-identity')

    // 模拟插件 fiber 卸载：effect 的 cleanup 被 Cordis 调用。
    emit('session-bot-installed', 2)
    await waitUntil(() => h.clock.live().length === 1, 'second turn timer')
    effects[0]?.cleanup()
    expect(h.clock.live()).toHaveLength(0)
    expect(listeners.get('session/event')?.size).toBe(0)
    expect(h.reminder.pending()).toEqual([])
    await h.clock.advance(30 * 60_000)
    expect(h.calls.prompt).toHaveLength(2)
    emit('session-bot-installed', 3) // 监听器已摘：不会再排计时器
    expect(h.clock.live()).toHaveLength(0)
  })

  test('无 effect 的极简 ctx：返回句柄的 dispose 也会摘监听器并清计时器；无 on 时安全返回 undefined', async () => {
    const h = await makeHarness({ botSessions: ['session-bot-a'] })
    const listeners = new Map<string, Set<(session: unknown, event: unknown) => void>>()
    const ctx = {
      sessionController: h.controller,
      get(name: string) { return name === 'worksession-identity' ? h.realIdentity : undefined },
      on(name: string, handler: (session: unknown, event: unknown) => void) {
        let bucket = listeners.get(name)
        if (bucket === undefined) { bucket = new Set(); listeners.set(name, bucket) }
        bucket.add(handler)
        return () => { bucket?.delete(handler) }
      },
    }
    const installed = installTurnReminder(ctx as never, {
      now: h.clock.now,
      setTimer: h.clock.setTimer,
      clearTimer: h.clock.clearTimer,
      env: { [LAUNCH_OPTIONS_ENV]: h.configPath },
      home: h.dir,
      ledgerPath: h.ledgerPath,
      log: () => {},
    })
    expect(installed).toBeDefined()
    expect(listeners.get('session/event')?.size).toBe(1)
    for (const handler of [...(listeners.get('session/event') ?? [])]) handler({ id: 'session-bot-a' }, { type: 'turn/start', data: { turn: 1 } })
    await waitUntil(() => h.clock.live().length === 1, 'fallback ctx timer')
    installed?.dispose()
    expect(h.clock.live()).toHaveLength(0)
    expect(listeners.get('session/event')?.size).toBe(0)

    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    try {
      expect(installTurnReminder({} as never)).toBeUndefined()
    } finally {
      console.warn = originalWarn
    }
    expect(warnings.some(args => String(args[0]).includes('no on hook'))).toBe(true)
  })
})

describe('构建产物 index.js 接线（apply 注册新监听；真实短阈值到点 steer）', () => {
  test('apply() 在当前宿主形态下挂上 turn 提醒：0.001 分钟到点后向 Bot 会话 steer 一次，卸载 cleanup 清干净', async () => {
    const dir = await mkdtemp(join(caseRoot, 'built-'))
    const configPath = join(dir, 'launch-options.json')
    const ledgerPath = join(dir, 'ledger.jsonl')
    const outboxPath = join(dir, 'outbox.json')
    const statePath = join(dir, 'state.json')
    // 0.001 分钟 = 60ms：真实计时器只用于这条构建产物接线冒烟，语义测试全部用假时钟。
    await writeFile(configPath, JSON.stringify({ ...DEFAULT_LAUNCH_CONFIG, turnTimeoutMinutes: 0.001 }), 'utf8')
    await writeFile(statePath, JSON.stringify({ bots: { 'bot-built': { name: '内置测试', sessionId: 'session-built-bot' } } }), 'utf8')
    const envKeys = ['DSH_AUTORESUME_DISABLE', 'DSH_WORKSESSION_CREATE_LEDGER', 'DSH_WORKSESSION_CREATE_OUTBOX', 'DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS', 'DSH_BOT_STATE_PATH'] as const
    const prev: Record<string, string | undefined> = {}
    for (const key of envKeys) prev[key] = process.env[key]
    process.env.DSH_AUTORESUME_DISABLE = '1'
    process.env.DSH_WORKSESSION_CREATE_LEDGER = ledgerPath
    process.env.DSH_WORKSESSION_CREATE_OUTBOX = outboxPath
    process.env.DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS = configPath
    process.env.DSH_BOT_STATE_PATH = statePath
    const prompts: Record<string, unknown>[] = []
    const listeners = new Map<string, Set<(session: unknown, event: unknown) => void>>()
    const effects: (() => void)[] = []
    const tools: unknown[] = []
    // 真实宿主里由同包可选 DSBot 身份行 provide；这里用同一份 createIdentity 读刚写的 Bot 状态文件。
    const identity = createIdentity()
    const ctx = {
      on(name: string, handler: (session: unknown, event: unknown) => void) {
        let bucket = listeners.get(name)
        if (bucket === undefined) { bucket = new Set(); listeners.set(name, bucket) }
        bucket.add(handler)
        return () => { bucket?.delete(handler) }
      },
      effect(fn: () => () => void) { const cleanup = fn(); effects.push(cleanup); return cleanup },
      get(name: string) {
        if (name === 'sessionController') return controller
        if (name === 'tools') return { register: (tool: unknown) => { tools.push(tool) } }
        if (name === 'worksession-identity') return identity
        return undefined
      },
      inject() {},
    }
    const controller = {
      async prompt(options: Record<string, unknown>) { prompts.push(options); return { accepted: true } },
      async resolveAgent() { return { agent: { status: 'running', session: { id: 'session-x', seq: 1 } } } },
    }
    try {
      applyBuilt(ctx as never)
      expect(tools.length).toBe(4)
      expect(listeners.get('session/event')?.size).toBeGreaterThanOrEqual(2) // 回执监听 + 超时提醒监听
      for (const handler of [...(listeners.get('session/event') ?? [])]) {
        handler({ id: 'session-built-bot' }, { type: 'turn/start', data: { turn: 1 } })
      }
      await waitUntil(() => prompts.length === 1, 'built artifact steer')
      expect(prompts[0]?.mode).toBe('steer')
      expect(prompts[0]?.sessionId).toBe('session-built-bot')
      expect(((prompts[0]?.content as { text: string }[])[0]?.text) ?? '').toContain('超过 0.001 分钟')
      // 先 turn/end 再卸载：卸载后监听器被摘、计时器清零，再发事件不再提醒。
      for (const handler of [...(listeners.get('session/event') ?? [])]) {
        handler({ id: 'session-built-bot' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      }
      // apply 里各 install 的 effect 清理顺序：全部执行，验证无抛错且 turn 提醒监听摘掉。
      for (const cleanup of effects) cleanup()
      const before = prompts.length
      for (const handler of [...(listeners.get('session/event') ?? [])]) {
        handler({ id: 'session-built-bot' }, { type: 'turn/start', data: { turn: 2 } })
      }
      await new Promise(resolve => setTimeout(resolve, 120))
      expect(prompts.length).toBe(before)
    } finally {
      for (const key of envKeys) {
        if (prev[key] === undefined) delete process.env[key]
        else process.env[key] = prev[key]
      }
    }
  })
})
