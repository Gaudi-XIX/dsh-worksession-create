// 工作对话守卫（2026-12-25 用户定）的验收用例：
// ① 非工作会话（主 Bot 会话、用户会话等）一律不准开后台任务：shell 的 run_in_background、
//    terminal_open、terminal_send 三个入口直接拒；② 非工作会话前台 ≥20 秒长等待无条件拦；
// ③ 工作对话（派单台账的被派目标一侧，含它派生的子代理）后台任务、终端、前台长等待全部放行；
// ④ 原有三条判据（schedule_create / read_session_transcript / list_dispatched_sessions）
//    仍以「本会话有在途派单（派单方）」为前提，行为不变。
// 判定口径与实现说明见 src/guards.ts 的 workSessionViewOf。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import { ReadThrottle, SCHEDULE_GUARD_KIND, THROTTLE_NOTICE_KIND, installToolGuards } from '../src/guards'

// 判定种类按字符串钉住：HEAD 上这三个常量还不存在，用例文件必须能加载才算真红。
// 实现里对应 NON_WORK_BACKGROUND_KIND / NON_WORK_TERMINAL_KIND / NON_WORK_FOREGROUND_SLEEP_KIND，取值一致。
const NON_WORK_BACKGROUND_KIND = 'NON_WORK_BACKGROUND_TASK'
const NON_WORK_TERMINAL_KIND = 'NON_WORK_TERMINAL'
const NON_WORK_FOREGROUND_SLEEP_KIND = 'NON_WORK_FOREGROUND_SLEEP'

const TMP_ROOT = uniqueTmpRoot('guards-work-session')
const MAIN = 'session-main-1'
const WORK = 'session-work-1'
const NOW = 1_000_000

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

/** 工具执行上下文里的 agent：宿主形状是 `{ id, session: { id, header } }`。 */
type AgentShape = { id: string; session: { id: string; header?: Record<string, unknown> } }

/** 主 Bot 会话 / 用户会话：不是子代理，header 里没有 origin: 'subagent'。 */
function ownSession(id: string): AgentShape {
  return { id, session: { id, header: { type: 'session', id } } }
}

/** 某会话内部派生出来的子代理会话：header 记 origin 与 parentSession。 */
function childOf(id: string, parent: string): AgentShape {
  return { id, session: { id, header: { type: 'session', id, origin: 'subagent', parentSession: parent } } }
}

async function makeEnv(
  records: LedgerRecord[] = [],
  status: Record<string, Status> = {},
  opts: { rootOf?: (agent: unknown) => unknown; now?: number } = {},
): Promise<(
  tool: string,
  args: Record<string, unknown>,
  agent?: AgentShape,
) => Promise<{ result: unknown; allowed: boolean }>> {
  envSeq += 1
  const ledgerPath = join(TMP_ROOT, `ledger-${envSeq}.jsonl`)
  await writeFile(ledgerPath, records.map(line => JSON.stringify(line)).join('\n') + (records.length === 0 ? '' : '\n'), 'utf8')

  const handlers = new Map<string, (exec: unknown, next: () => unknown) => unknown>()
  const ctx: Record<string, unknown> = {
    on: (name: string, handler: (exec: unknown, next: () => unknown) => unknown) => handlers.set(name, handler),
    sessionController: {
      async resolveAgent(sessionId: string) {
        const st = status[sessionId]
        return { agent: { session: { id: sessionId, seq: 42 }, ...(st === undefined ? {} : { status: st }) } }
      },
    },
  }
  if (opts.rootOf !== undefined) ctx.subagents = { rootOf: opts.rootOf }
  installToolGuards(ctx as never, {
    ledgerPath,
    now: () => opts.now ?? NOW,
    throttle: new ReadThrottle(10 * 60 * 1000, () => NOW),
  })
  return async (tool: string, args: Record<string, unknown>, agent: AgentShape = ownSession(MAIN)) => {
    const handler = handlers.get('tools/pre-execute')
    if (handler === undefined) throw new Error('no tools/pre-execute handler registered')
    let allowed = false
    const result = await handler({ name: tool, arguments: args, agent }, () => {
      allowed = true
      return { kind: 'allow' }
    })
    return { result, allowed }
  }
}

const NEUTRAL_FORBIDDEN = /Bot|main session|\bI\b|I'|Refused/

/** 台账里 WORK 是被派目标（派单方是 MAIN）：WORK 及其子代理都为工作对话。 */
const WORK_DISPATCH = rec(WORK, MAIN)

type JobCall = { op: 'kill' | 'wait' | 'remove'; id: string; owner?: string }
type PostEnvResult = { decision: unknown; nextCalled: boolean; jobCalls: JobCall[] }

/** 装第二组守卫（`tools/post-execute`），并给一个可记录调用的假 job 注册表。 */
async function makePostEnv(
  records: LedgerRecord[] = [],
  status: Record<string, Status> = {},
): Promise<(
  tool: string,
  result: { isError?: boolean; value?: Record<string, unknown> },
  agent?: AgentShape,
) => Promise<PostEnvResult>> {
  envSeq += 1
  const ledgerPath = join(TMP_ROOT, `ledger-post-${envSeq}.jsonl`)
  await writeFile(ledgerPath, records.map(line => JSON.stringify(line)).join('\n') + (records.length === 0 ? '' : '\n'), 'utf8')

  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const jobCalls: JobCall[] = []
  const jobs = {
    kill(id: string, owner?: string) {
      jobCalls.push({ op: 'kill', id, owner })
      return 'requested' as const
    },
    async wait(id: string, _timeoutMs: number, owner?: string) {
      jobCalls.push({ op: 'wait', id, owner })
      return { status: 'killed' }
    },
    remove(id: string, owner?: string) {
      jobCalls.push({ op: 'remove', id, owner })
    },
  }
  const ctx: Record<string, unknown> = {
    on: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
    sessionController: {
      async resolveAgent(sessionId: string) {
        const st = status[sessionId]
        return { agent: { session: { id: sessionId, seq: 42 }, ...(st === undefined ? {} : { status: st }) } }
      },
    },
    jobs,
  }
  installToolGuards(ctx as never, {
    ledgerPath,
    now: () => NOW,
    throttle: new ReadThrottle(10 * 60 * 1000, () => NOW),
  })
  return async (tool, result, agent = ownSession(MAIN)) => {
    const handler = handlers.get('tools/post-execute')
    if (handler === undefined) throw new Error('no tools/post-execute handler registered')
    let nextCalled = false
    const decision = await handler({ name: tool, arguments: {}, agent }, result, () => {
      nextCalled = true
      return { kind: 'accept' }
    })
    return { decision, nextCalled, jobCalls }
  }
}

describe('非工作会话：后台任务三个入口一律拒', () => {
  test('① 主会话 ops_bash run_in_background → 拒（HEAD 上放行，红）', async () => {
    const invoke = await makeEnv()
    const { result, allowed } = await invoke('ops_bash', { command: 'bun run build', run_in_background: true })
    expect(allowed).toBe(false)
    expect((result as { kind: string }).kind).toBe('deny')
    expect((result as { info: { name: string } }).info.name).toBe(NON_WORK_BACKGROUND_KIND)
    const reason = (result as { reason: string }).reason
    expect(reason).toContain('工具调用被拦下')
    expect(reason).toContain('可以改为')
    expect(reason).not.toMatch(NEUTRAL_FORBIDDEN)
  })

  test('主会话 pwsh/bash 的 run_in_background 同样拒；run_in_background=false 或不传 → 放行', async () => {
    const invoke = await makeEnv()
    expect((await invoke('pwsh', { command: 'Get-ChildItem', run_in_background: true })).allowed).toBe(false)
    expect((await invoke('bash', { command: 'ls -la', run_in_background: true })).allowed).toBe(false)
    expect((await invoke('bash', { command: 'ls -la', run_in_background: false })).allowed).toBe(true)
    expect((await invoke('ops_bash', { command: 'ls -la' })).allowed).toBe(true)
    expect((await invoke('bash', { command: 'sleep 5', run_in_background: true })).allowed).toBe(false)
  })

  test('② 主会话 terminal_open → 拒（HEAD 上根本不守卫，红）', async () => {
    const invoke = await makeEnv()
    const { result, allowed } = await invoke('terminal_open', { type: 'shell' })
    expect(allowed).toBe(false)
    expect((result as { kind: string }).kind).toBe('deny')
    expect((result as { info: { name: string } }).info.name).toBe(NON_WORK_TERMINAL_KIND)
    const reason = (result as { reason: string }).reason
    expect(reason).toContain('工具调用被拦下')
    expect(reason).toContain('可以改为')
    expect(reason).not.toMatch(NEUTRAL_FORBIDDEN)
  })

  test('③ 主会话 terminal_send → 拒（不做 sleep 文本扫描，直接拒）', async () => {
    const invoke = await makeEnv()
    const { result, allowed } = await invoke('terminal_send', { sessionId: 'term-1', text: 'ls' })
    expect(allowed).toBe(false)
    expect((result as { kind: string }).kind).toBe('deny')
    expect((result as { info: { name: string } }).info.name).toBe(NON_WORK_TERMINAL_KIND)
  })

  test('④ 主会话没有在途派单时前台 sleep 600 → 拒（HEAD 上放行，红）', async () => {
    const invoke = await makeEnv()
    const { result, allowed } = await invoke('ops_bash', { command: 'sleep 600' })
    expect(allowed).toBe(false)
    expect((result as { kind: string }).kind).toBe('deny')
    expect((result as { info: { name: string } }).info.name).toBe(NON_WORK_FOREGROUND_SLEEP_KIND)
    const reason = (result as { reason: string }).reason
    expect(reason).toContain('工具调用被拦下')
    expect(reason).toContain('可以改为')
    expect(reason).not.toMatch(NEUTRAL_FORBIDDEN)
  })

  test('主会话即使名下有在途派单，长等待依旧拒（不再看派单前提）', async () => {
    const invoke = await makeEnv([rec('session-target-busy', MAIN)], { 'session-target-busy': 'running' })
    expect((await invoke('ops_bash', { command: 'sleep 240' })).allowed).toBe(false)
  })

  test('主会话短等待与 script_path 内部等待：放行（script_path 是已知残留，本笔不扫）', async () => {
    const invoke = await makeEnv()
    expect((await invoke('ops_bash', { command: 'sleep 5' })).allowed).toBe(true)
    expect((await invoke('bash', { command: 'ls -la' })).allowed).toBe(true)
    expect((await invoke('ops_bash', { command: 'sleep 600', script_path: '/tmp/x.sh' })).allowed).toBe(true)
  })
})

describe('非工作会话：前台超时自动转后台在结果层被拦并终止', () => {
  test('ops_bash promoted → block，kill/wait/remove 都带同一 job 与 owner', async () => {
    const env = await makePostEnv()
    const { decision, nextCalled, jobCalls } = await env('ops_bash', {
      isError: false,
      value: { kind: 'promoted', jobId: 'bash-1', label: 'bun run build', timeoutMs: 120_000, output: '' },
    })
    expect(nextCalled).toBe(false)
    expect((decision as { kind: string }).kind).toBe('block')
    expect((decision as { info: { name: string } }).info.name).toBe(NON_WORK_BACKGROUND_KIND)
    expect((decision as { info: { resultKind: string } }).info.resultKind).toBe('promoted')
    const reason = (decision as { feedback: { text: string }[] }).feedback.map(part => part.text).join('\n')
    expect(reason).toContain('工具调用被拦下')
    expect(reason).toContain('前台命令超时后不能转成后台任务')
    expect(reason).not.toMatch(NEUTRAL_FORBIDDEN)
    expect(jobCalls.map(call => call.op)).toEqual(['kill', 'wait', 'remove'])
    expect(jobCalls.every(call => call.id === 'bash-1' && call.owner === MAIN)).toBe(true)
  })

  test('pwsh promoted 同样拦；显式背景结果（绕过 pre-execute 时）也拦', async () => {
    const promoted = await makePostEnv()
    const first = await promoted('pwsh', { isError: false, value: { kind: 'promoted', jobId: 'pwsh-1', label: 'x' } })
    expect(first.nextCalled).toBe(false)
    expect((first.decision as { kind: string }).kind).toBe('block')
    expect(first.jobCalls.map(call => call.op)).toEqual(['kill', 'wait', 'remove'])

    const background = await makePostEnv()
    const second = await background('pwsh', { isError: false, value: { kind: 'background', jobId: 'pwsh-2', label: 'x' } })
    expect(second.nextCalled).toBe(false)
    expect((second.decision as { kind: string }).kind).toBe('block')
    expect(second.jobCalls.map(call => call.op)).toEqual(['kill', 'wait', 'remove'])
  })

  test('工作对话 promoted → 原样接受，不动 job', async () => {
    const env = await makePostEnv([WORK_DISPATCH], { [WORK]: 'idle' })
    const { decision, nextCalled, jobCalls } = await env(
      'ops_bash',
      { isError: false, value: { kind: 'promoted', jobId: 'bash-work', label: 'build', timeoutMs: 120_000 } },
      ownSession(WORK),
    )
    expect(nextCalled).toBe(true)
    expect((decision as { kind: string }).kind).toBe('accept')
    expect(jobCalls).toEqual([])
  })

  test('非工作会话普通 foreground 结果与失败结果原样放行', async () => {
    const env = await makePostEnv()
    expect((await env('ops_bash', { isError: false, value: { kind: 'foreground', exitCode: 0 } })).nextCalled).toBe(true)
    expect((await env('pwsh', { isError: true, value: { kind: 'promoted', jobId: 'pwsh-failed' } })).nextCalled).toBe(true)
  })
})

describe('工作对话（台账被派目标一侧）全部放行', () => {
  test('⑤ 工作对话 run_in_background → 放行（HEAD 上即绿）', async () => {
    const invoke = await makeEnv([WORK_DISPATCH], { [WORK]: 'idle' })
    expect((await invoke('ops_bash', { command: 'bun run build', run_in_background: true }, ownSession(WORK))).allowed).toBe(true)
  })

  test('⑥ 工作对话前台 sleep 600 → 放行（HEAD 上即绿）', async () => {
    const invoke = await makeEnv([WORK_DISPATCH], { [WORK]: 'idle' })
    expect((await invoke('ops_bash', { command: 'sleep 600' }, ownSession(WORK))).allowed).toBe(true)
  })

  test('工作对话的终端入口放行', async () => {
    const invoke = await makeEnv([WORK_DISPATCH], { [WORK]: 'idle' })
    expect((await invoke('terminal_open', { type: 'shell' }, ownSession(WORK))).allowed).toBe(true)
    expect((await invoke('terminal_send', { sessionId: 'term-1', text: 'ls' }, ownSession(WORK))).allowed).toBe(true)
  })

  test('工作对话自己还有在途派单时照样放行（单件后台活是合法用法）', async () => {
    const records = [WORK_DISPATCH, rec('session-target-under-work', WORK)]
    const invoke = await makeEnv(records, { [WORK]: 'idle', 'session-target-under-work': 'running' })
    expect((await invoke('ops_bash', { command: 'bun run build', run_in_background: true }, ownSession(WORK))).allowed).toBe(true)
    expect((await invoke('ops_bash', { command: 'sleep 600' }, ownSession(WORK))).allowed).toBe(true)
  })

  test('工作对话内部派生的子代理（subagents.rootOf 追到台账目标）不算误拦', async () => {
    const CHILD = 'session-child-1'
    const rootOf = (agent: unknown): unknown => {
      const id = (agent as AgentShape).id
      return { id: id === CHILD ? WORK : id, session: { id: id === CHILD ? WORK : id } }
    }
    const invoke = await makeEnv([WORK_DISPATCH], { [WORK]: 'idle' }, { rootOf })
    expect((await invoke('ops_bash', { command: 'bun run build', run_in_background: true }, childOf(CHILD, WORK))).allowed).toBe(true)
    expect((await invoke('ops_bash', { command: 'sleep 600' }, childOf(CHILD, WORK))).allowed).toBe(true)
    expect((await invoke('terminal_open', { type: 'shell' }, childOf(CHILD, WORK))).allowed).toBe(true)
  })

  test('宿主没有 subagents 服务时，沿会话 header.parentSession 也认得出工作对话的子代理', async () => {
    const CHILD = 'session-child-2'
    const invoke = await makeEnv([WORK_DISPATCH], { [WORK]: 'idle' })
    expect((await invoke('ops_bash', { command: 'bun run build', run_in_background: true }, childOf(CHILD, WORK))).allowed).toBe(true)
    expect((await invoke('terminal_send', { sessionId: 'term-1', text: 'ls' }, childOf(CHILD, WORK))).allowed).toBe(true)
  })

  test('主会话派生的子代理仍是非工作会话：后台任务与长等待照拒', async () => {
    const CHILD = 'session-child-main'
    const rootOf = (agent: unknown): unknown => ({ id: MAIN, session: { id: MAIN } })
    const invoke = await makeEnv([rec('session-target-x', MAIN)], { 'session-target-x': 'idle' }, { rootOf })
    const agent = childOf(CHILD, MAIN)
    expect((await invoke('ops_bash', { command: 'bun run build', run_in_background: true }, agent)).allowed).toBe(false)
    expect((await invoke('ops_bash', { command: 'sleep 600' }, agent)).allowed).toBe(false)
  })
})

describe('回归：原有三条判据行为不变（前提仍是派单方有在途派单）', () => {
  const NEAR_RRULE = 'DTSTART;TZID=Asia/Shanghai:20261224T012000\nRRULE:FREQ=DAILY;COUNT=1'

  // 定时器判据要看「下一次触发是否 ≤10 分钟」，所以这一组把时钟钉在 DTSTART 之前 1 分钟。
  const AT = Date.parse('2026-12-24T01:12:59+08:00')

  test('schedule_create：有在途派单时仍拒短定时器，无在途派单时仍放行', async () => {
    const busy = await makeEnv([rec('session-target-20', MAIN)], { 'session-target-20': 'running' }, { now: AT })
    const denied = await busy('schedule_create', { target: 'this_session', rrule: NEAR_RRULE })
    expect(denied.allowed).toBe(false)
    expect((denied.result as { info: { name: string } }).info.name).toBe(SCHEDULE_GUARD_KIND)
    const idle = await makeEnv([rec('session-target-21', MAIN)], { 'session-target-21': 'idle' }, { now: AT })
    expect((await idle('schedule_create', { target: 'this_session', rrule: NEAR_RRULE })).allowed).toBe(true)
  })

  test('read_session_transcript：有在途派单时仍限流，无在途派单时仍放行', async () => {
    const busy = await makeEnv([rec('session-target-22', MAIN)], { 'session-target-22': 'running' })
    expect((await busy('read_session_transcript', { sessionId: 'session-target-22' })).allowed).toBe(true)
    const second = await busy('read_session_transcript', { sessionId: 'session-target-22' })
    expect(second.allowed).toBe(false)
    expect((second.result as { info: { name: string } }).info.name).toBe(THROTTLE_NOTICE_KIND)
    const idle = await makeEnv([rec('session-target-23', MAIN)], { 'session-target-23': 'idle' })
    expect((await idle('read_session_transcript', { sessionId: 'session-target-23' })).allowed).toBe(true)
    expect((await idle('read_session_transcript', { sessionId: 'session-target-23' })).allowed).toBe(true)
  })

  test('list_dispatched_sessions：有在途派单时仍限流，无在途派单时仍放行', async () => {
    const busy = await makeEnv([rec('session-target-24', MAIN)], { 'session-target-24': 'running' })
    expect((await busy('list_dispatched_sessions', {})).allowed).toBe(true)
    expect((await busy('list_dispatched_sessions', {})).allowed).toBe(false)
    const idle = await makeEnv()
    expect((await idle('list_dispatched_sessions', {})).allowed).toBe(true)
    expect((await idle('list_dispatched_sessions', {})).allowed).toBe(true)
  })
})