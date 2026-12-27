// 通用四项防呆的单元测试：
// ① 有在途派单的调用方会话：前台长 sleep 拦截（含复合命令、pwsh）；无在途派单不拦；
// ② 在途转录/台账限流；③ schedule_create 短定时器守卫；④ 拒绝文案中性中文。
// 直接测纯函数，再用假 ctx 驱动 installToolGuards 挂上的 tools/pre-execute 监听器。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import {
  NON_WORK_FOREGROUND_SLEEP_KIND,
  ReadThrottle,
  SCHEDULE_GUARD_KIND,
  THROTTLE_NOTICE_KIND,
  findLongSleep,
  installToolGuards,
  parseDtstart,
  scanLongSleeps,
  scheduleVerdict,
} from '../src/guards'

const TMP_ROOT = uniqueTmpRoot('guards')
const MAIN = 'session-main-1'
const WORK = 'session-work-1'

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
})
afterAll(async () => {
  await rm(TMP_ROOT, { force: true, recursive: true })
})

let envSeq = 0
type LedgerRecord = {
  sessionId: string
  title: string
  placement: string
  dispatchedAt: number
  promptHead: string
  dispatcherSessionId: string
  notifiedAt?: number
}

function rec(sessionId: string, caller: string, extra: Partial<LedgerRecord> = {}): LedgerRecord {
  return { sessionId, title: 't', placement: 'p', dispatchedAt: 1, promptHead: 'h', dispatcherSessionId: caller, ...extra }
}

type Status = 'running' | 'idle'

async function makeEnv(
  records: LedgerRecord[] = [],
  status: Record<string, Status> = {},
  now: number = 1_000_000,
): Promise<{
  invoke: (tool: string, args: Record<string, unknown>, caller?: string) => Promise<{ result: unknown; allowed: boolean }>
  nowRef: { t: number }
}> {
  envSeq += 1
  const ledgerPath = join(TMP_ROOT, `ledger-${envSeq}.jsonl`)
  await writeFile(ledgerPath, records.map(line => JSON.stringify(line)).join('\n') + (records.length === 0 ? '' : '\n'), 'utf8')

  const handlers = new Map<string, (exec: unknown, next: () => unknown) => unknown>()
  const ctx = {
    on: (name: string, handler: (exec: unknown, next: () => unknown) => unknown) => handlers.set(name, handler),
    sessionController: {
      async resolveAgent(sessionId: string) {
        const st = status[sessionId]
        return { agent: { session: { id: sessionId, seq: 42 }, ...(st === undefined ? {} : { status: st }) } }
      },
    },
  }
  const nowRef = { t: now }
  installToolGuards(ctx as never, {
    ledgerPath,
    now: () => nowRef.t,
    throttle: new ReadThrottle(10 * 60 * 1000, () => nowRef.t),
  })
  const invoke = async (tool: string, args: Record<string, unknown>, caller = MAIN) => {
    const handler = handlers.get('tools/pre-execute')
    if (handler === undefined) throw new Error('no tools/pre-execute handler registered')
    let allowed = false
    const result = await handler({ name: tool, arguments: args, agent: { session: { id: caller } } }, () => {
      allowed = true
      return { kind: 'allow' }
    })
    return { result, allowed }
  }
  return { invoke, nowRef }
}

const NEUTRAL_FORBIDDEN = /Bot|main session|\bI\b|I'|Refused/

describe('前台长 sleep 识别', () => {
  test('短 sleep（<20s）不命中，≥20s 命中', () => {
    expect(findLongSleep('sleep 5')).toBeUndefined()
    expect(findLongSleep('sleep 19')).toBeUndefined()
    expect(findLongSleep('sleep 20')?.seconds).toBe(20)
    expect(findLongSleep('sleep 240')?.seconds).toBe(240)
  })

  test('复合命令里的 sleep 照样命中', () => {
    const hit = findLongSleep('sleep 240; cd /d/DSBOT; tail -n 20 run.log')
    expect(hit?.seconds).toBe(240)
    expect(findLongSleep('cd /x && sleep 10 && sleep 25')?.seconds).toBe(25)
    expect(findLongSleep('sleep 10 && sleep 15')).toBeUndefined()
  })

  test('带单位与 PowerShell Start-Sleep', () => {
    expect(findLongSleep('sleep 30s')?.seconds).toBe(30)
    expect(findLongSleep('sleep 0.5m')?.seconds).toBe(30)
    expect(findLongSleep('Start-Sleep -Seconds 30')?.kind).toBe('start-sleep')
    expect(findLongSleep('Start-Sleep -Milliseconds 25000')?.seconds).toBe(25)
    expect(findLongSleep('Start-Sleep -s 20')?.seconds).toBe(20)
    expect(findLongSleep('Start-Sleep 5')).toBeUndefined()
    expect(findLongSleep('Start-Sleep -Milliseconds 5000')).toBeUndefined()
  })

  test('认不出的时长/无关命令放行', () => {
    expect(scanLongSleeps('echo hi')).toEqual([])
    expect(findLongSleep('sleep $DURATION')).toBeUndefined()
    expect(findLongSleep('timeout /t 60')).toBeUndefined()
  })
})

describe('pre-execute：前台长 sleep 按工作对话判据拦（非工作会话一律拦，工作对话放行）', () => {
  test('非工作会话即使名下有在途 running 派单，sleep 240 → 拒绝并给出口（中性中文，无 Bot 自述）', async () => {
    const env = await makeEnv([rec('session-target-0', MAIN)], { 'session-target-0': 'running' })
    const { result, allowed } = await env.invoke('ops_bash', { command: 'sleep 240; cd x; tail -f y' })
    expect(allowed).toBe(false)
    expect((result as { kind: string }).kind).toBe('deny')
    expect((result as { info: { name: string } }).info.name).toBe(NON_WORK_FOREGROUND_SLEEP_KIND)
    const reason = (result as { reason: string }).reason
    expect(reason).toContain('工具调用被拦下')
    expect(reason).toContain('不是工作对话')
    expect(reason).toContain('可以改为')
    expect(reason).toContain('job_output({wait:true})')
    expect(reason).not.toMatch(NEUTRAL_FORBIDDEN)
  })

  test('有在途派单时短 sleep / 无 sleep 放行', async () => {
    const env = await makeEnv([rec('session-target-1', MAIN)], { 'session-target-1': 'running' })
    expect((await env.invoke('ops_bash', { command: 'sleep 5' })).allowed).toBe(true)
    expect((await env.invoke('bash', { command: 'ls -la' })).allowed).toBe(true)
  })

  test('有在途派单时 pwsh Start-Sleep 30 → 拒绝', async () => {
    const env = await makeEnv([rec('session-target-2', MAIN)], { 'session-target-2': 'running' })
    const { allowed, result } = await env.invoke('pwsh', { command: 'Start-Sleep -Seconds 30; Get-Process' })
    expect(allowed).toBe(false)
    expect((result as { info: { name: string } }).info.name).toBe(NON_WORK_FOREGROUND_SLEEP_KIND)
  })

  test('非工作会话没有在途派单也照样拦长 sleep；工作对话即使有在途派单也放行', async () => {
    const empty = await makeEnv()
    expect((await empty.invoke('ops_bash', { command: 'sleep 240' })).allowed).toBe(false)
    const idle = await makeEnv([rec('session-target-3', MAIN)], { 'session-target-3': 'idle' })
    expect((await idle.invoke('ops_bash', { command: 'sleep 240' })).allowed).toBe(false)
    const done = await makeEnv([rec('session-target-4', MAIN, { notifiedAt: 2 })], { 'session-target-4': 'running' })
    expect((await done.invoke('ops_bash', { command: 'sleep 240' })).allowed).toBe(false)
    // WORK 出现在台账被派目标一侧才算工作对话；它自己名下还挂着在途派单也照样放行。
    const busy = await makeEnv([rec('session-target-5', MAIN), rec(WORK, 'session-dispatcher-0')], { 'session-target-5': 'running' })
    expect((await busy.invoke('ops_bash', { command: 'sleep 240' }, WORK)).allowed).toBe(true)
  })

  test('script_path 内部 sleep 属未覆盖残留：放行', async () => {
    const env = await makeEnv([rec('session-target-6', MAIN)], { 'session-target-6': 'running' })
    expect((await env.invoke('ops_bash', { command: 'sleep 240', script_path: '/tmp/x.sh' })).allowed).toBe(true)
  })

  test('真实 cordis 形状：直接读 ctx.sessionController 抛错时改走 ctx.get，仍能拦下', async () => {
    envSeq += 1
    const ledgerPath = join(TMP_ROOT, `ledger-${envSeq}.jsonl`)
    await writeFile(ledgerPath, JSON.stringify(rec('session-target-7', MAIN)) + '\n', 'utf8')
    const handlers = new Map<string, (exec: unknown, next: () => unknown) => unknown>()
    const controller = {
      async resolveAgent(sessionId: string) {
        return { agent: { session: { id: sessionId, seq: 42 }, status: 'running' } }
      },
    }
    const ctx = {
      get(name: string) {
        return name === 'sessionController' ? controller : undefined
      },
      get sessionController(): never {
        throw new Error('cannot get property "sessionController" without inject')
      },
      on(name: string, handler: (exec: unknown, next: () => unknown) => unknown) {
        handlers.set(name, handler)
      },
    }
    installToolGuards(ctx as never, { ledgerPath })
    const handler = handlers.get('tools/pre-execute')
    if (handler === undefined) throw new Error('no handler')
    const result = await handler(
      { name: 'ops_bash', arguments: { command: 'sleep 240' }, agent: { session: { id: MAIN } } },
      () => ({ kind: 'allow' }),
    )
    expect((result as { kind: string }).kind).toBe('deny')
  })
})

describe('在途转录/台账限流', () => {
  test('running 且无终态回执：同目标 10 分钟只放行第一次，full:true 放行', async () => {
    const env = await makeEnv([rec('session-target-10', MAIN)], { 'session-target-10': 'running' })
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-10' })).allowed).toBe(true)
    const second = await env.invoke('read_session_transcript', { sessionId: 'session-target-10' })
    expect(second.allowed).toBe(false)
    expect((second.result as { info: { name: string } }).info.name).toBe(THROTTLE_NOTICE_KIND)
    const reason = (second.result as { reason: string }).reason
    expect(reason).toContain('可以改为')
    expect(reason).not.toMatch(NEUTRAL_FORBIDDEN)
    // 提示必须按真实行为写：full 只绕过在途限流，不是取全文；要更多内容用更大的 last（1..200）。
    expect(reason).toContain('full: true')
    expect(reason).toContain('只绕过在途限流')
    expect(reason).toContain('不改变返回条数或截断')
    expect(reason).toContain('last（1..200）')
    expect(reason).not.toMatch(/取全文|看全文|全文/)
    expect(reason).not.toContain('用户明确要求')
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-10', full: true })).allowed).toBe(true)
  })

  test('目标 idle / 终态回执已到 / 非本插件派单 → 放行', async () => {
    const idleEnv = await makeEnv([rec('session-target-idle', MAIN)], { 'session-target-idle': 'idle' })
    expect((await idleEnv.invoke('read_session_transcript', { sessionId: 'session-target-idle' })).allowed).toBe(true)
    expect((await idleEnv.invoke('read_session_transcript', { sessionId: 'session-target-idle' })).allowed).toBe(true)

    const notifiedEnv = await makeEnv([rec('session-target-done', MAIN, { notifiedAt: 2 })], { 'session-target-done': 'running' })
    expect((await notifiedEnv.invoke('read_session_transcript', { sessionId: 'session-target-done' })).allowed).toBe(true)
    expect((await notifiedEnv.invoke('read_session_transcript', { sessionId: 'session-target-done' })).allowed).toBe(true)

    const notDispatched = await makeEnv([], { 'session-external': 'running' })
    expect((await notDispatched.invoke('read_session_transcript', { sessionId: 'session-external' })).allowed).toBe(true)
  })

  test('10 分钟窗口过后再次放行', async () => {
    const env = await makeEnv([rec('session-target-11', MAIN)], { 'session-target-11': 'running' })
    const nowRef = env.nowRef
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-11' })).allowed).toBe(true)
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-11' })).allowed).toBe(false)
    nowRef.t += 11 * 60 * 1000
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-11' })).allowed).toBe(true)
  })

  test('list_dispatched_sessions 同样限流；无在途派单的会话与 full:true 放行', async () => {
    const env = await makeEnv([rec('session-target-12', MAIN)], { 'session-target-12': 'running' })
    expect((await env.invoke('list_dispatched_sessions', {})).allowed).toBe(true)
    const second = await env.invoke('list_dispatched_sessions', {})
    expect(second.allowed).toBe(false)
    expect((second.result as { info: { name: string } }).info.name).toBe(THROTTLE_NOTICE_KIND)
    const reason = (second.result as { reason: string }).reason
    expect(reason).toContain('可以改为')
    expect(reason).not.toMatch(NEUTRAL_FORBIDDEN)
    // 列表提示同样按真实行为写：full 只绕过在途限流，不改变返回内容；要看更多调大 limit 或用 all。
    expect(reason).toContain('full: true')
    expect(reason).toContain('只绕过在途限流')
    expect(reason).toContain('不改变返回内容')
    expect(reason).toContain('limit（1..20）')
    expect(reason).toContain('all: true')
    expect(reason).not.toMatch(/取全文|看全文|全文/)
    expect(reason).not.toContain('用户明确要求')
    expect((await env.invoke('list_dispatched_sessions', { full: true })).allowed).toBe(true)
    expect((await env.invoke('list_dispatched_sessions', {}, WORK)).allowed).toBe(true)
  })
})

describe('schedule_create 守卫', () => {
  const NOW = Date.parse('2026-12-24T01:12:59+08:00')

  test('parseDtstart：TZID 按 +08:00，Z 按 UTC', () => {
    expect(parseDtstart('DTSTART;TZID=Asia/Shanghai:20261224T012000')).toBe(Date.parse('2026-12-24T01:20:00+08:00'))
    expect(parseDtstart('DTSTART:20261224T012000Z')).toBe(Date.parse('2026-12-24T01:20:00Z'))
  })

  test('一次性 10 分钟内 / 高频 → 拒绝；远期 / 非 this_session → 放行', () => {
    const near = 'DTSTART;TZID=Asia/Shanghai:20261224T012000\nRRULE:FREQ=DAILY;COUNT=1'
    expect(scheduleVerdict({ target: 'this_session', rrule: near }, NOW).deny).toBe(true)
    const far = 'DTSTART;TZID=Asia/Shanghai:20261224T030000\nRRULE:FREQ=DAILY;COUNT=1'
    expect(scheduleVerdict({ target: 'this_session', rrule: far }, NOW).deny).toBe(false)
    const everyMinute = 'DTSTART;TZID=Asia/Shanghai:20261224T020000\nRRULE:FREQ=MINUTELY'
    expect(scheduleVerdict({ target: 'this_session', rrule: everyMinute }, NOW).deny).toBe(true)
    expect(scheduleVerdict({ target: 'new_once', rrule: near }, NOW).deny).toBe(false)
    expect(scheduleVerdict({ rrule: near }, NOW).deny).toBe(true)
  })

  test('拒绝文案中性中文', () => {
    const near = 'DTSTART;TZID=Asia/Shanghai:20261224T012000\nRRULE:FREQ=DAILY;COUNT=1'
    const verdict = scheduleVerdict({ target: 'this_session', rrule: near }, NOW)
    if (!verdict.deny) throw new Error('expected deny')
    expect(verdict.reason).toContain('工具调用被拦下')
    expect(verdict.reason).toContain('可以改为')
    expect(verdict.reason).not.toMatch(NEUTRAL_FORBIDDEN)
  })

  test('pre-execute：有在途 running 派单才拦，无在途放行', async () => {
    const busy = await makeEnv([rec('session-target-20', MAIN)], { 'session-target-20': 'running' }, NOW)
    const near = 'DTSTART;TZID=Asia/Shanghai:20261224T012000\nRRULE:FREQ=DAILY;COUNT=1'
    const denied = await busy.invoke('schedule_create', { target: 'this_session', rrule: near })
    expect(denied.allowed).toBe(false)
    expect((denied.result as { info: { name: string } }).info.name).toBe(SCHEDULE_GUARD_KIND)
    expect((denied.result as { reason: string }).reason).toContain('可以改为')

    const idle = await makeEnv([rec('session-target-21', MAIN)], { 'session-target-21': 'idle' }, NOW)
    expect((await idle.invoke('schedule_create', { target: 'this_session', rrule: near })).allowed).toBe(true)

    const other = await makeEnv([rec('session-target-22', MAIN)], { 'session-target-22': 'running' }, NOW)
    expect((await other.invoke('schedule_create', { target: 'this_session', rrule: near }, WORK)).allowed).toBe(true)
  })
})
