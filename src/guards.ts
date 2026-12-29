// 工具/宿主层防呆，分两组：
//
//   A. 工作对话判据（2026-12-25 用户定）：每次调用先按本插件自己的派送台账判一次「工作对话」身份——
//      调用方会话出现在台账的**被派目标**一侧（`record.sessionId`）就是工作对话；工作对话内部派生的
//      子代理沿子代理树根（宿主 `subagents.rootOf`）或会话 header 的 `parentSession` 一并算进来，
//      不把子代理误拦。非工作会话（主 Bot 会话、用户会话等）一律不准开后台任务——shell 的
//      `run_in_background`、`terminal_open`、`terminal_send` 直接拒——前台 ≥20 秒长等待也无条件拦，
//      不看本会话有没有在途派单；工作对话相反，后台任务、终端、前台长等待全部放行
//      （单件后台活如 build 脚本跑完取输出是合法用法）。
//
//   B. 在途判据（不扩）：调用方作为**派单方**名下还有「未收到终态回执、且目标仍在跑」的派单时，
//      仍拦短定时器轮询与在途读限流；没有在途派单照旧放行。原先前台长 sleep 的「有在途才拦」
//      前提已由 A 组取代：非工作会话一律拦，工作对话一律放行。
//
// 全部挂在宿主的 `tools/pre-execute` 事件上：只在工具调用事件上做机械检查，
// 不新增后台轮询、不常驻扫描，也不新造存储、不另起台账。
//
// 文案口径：拒绝统一为中性中文「工具调用被拦下：<事实>；可以改为：<出路>」，
// 不出现英文第一人称，也不另起消息、不加头像/名称/颜色。
import type { DispatchRecord, HostCtx } from './core'
import { SUBAGENTS_SERVICE, defaultLedgerPath, dispatcherSessionOf, readLedger } from './core'

/** shell 类工具里值得查睡眠时长、也带 `run_in_background` 的：任务点名的三个。 */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['ops_bash', 'pwsh', 'bash'])

/** 终端类工具：只给工作对话用。非工作会话没有合法的后台终端用法，直接拒，不做 sleep 文本扫描。 */
export const TERMINAL_TOOLS: ReadonlySet<string> = new Set(['terminal_open', 'terminal_send'])

/** 单个睡眠时长达到这个秒数（含）就算「前台长 sleep」：非工作会话无条件拦，工作对话放行。 */
export const MIN_FOREGROUND_SLEEP_SECONDS = 20

/** 在途转录/台账限流窗口：同一目标 10 分钟内只放行第一次读。 */
export const READ_THROTTLE_WINDOW_MS = 10 * 60 * 1000

/** schedule 守卫看「下一次触发是否 ≤ 10 分钟」。 */
export const SCHEDULE_GUARD_WINDOW_MS = 10 * 60 * 1000

// B 组（在途判据）的拒绝种类。
export const THROTTLE_NOTICE_KIND = 'IN_FLIGHT_READ_THROTTLED'
export const SCHEDULE_GUARD_KIND = 'IN_FLIGHT_SCHEDULE_TIMER'
// A 组（工作对话判据）的拒绝种类。
/** 非工作会话开后台任务（shell 的 `run_in_background`）。 */
export const NON_WORK_BACKGROUND_KIND = 'NON_WORK_BACKGROUND_TASK'
/** 非工作会话碰终端（`terminal_open` / `terminal_send`）。 */
export const NON_WORK_TERMINAL_KIND = 'NON_WORK_TERMINAL'
/** 非工作会话前台长等待。原先叫 `IN_FLIGHT_FOREGROUND_SLEEP`，前提已撤掉，故改名。 */
export const NON_WORK_FOREGROUND_SLEEP_KIND = 'NON_WORK_FOREGROUND_SLEEP'
/** 非工作会话的 promoted/background 结果要终止并移除 job 时，等待结算的上限。 */
export const NON_WORK_JOB_STOP_TIMEOUT_MS = 5_000

// ---------------------------------------------------------------------------
// ① 前台长 sleep 识别（GNU `sleep` 与 PowerShell `Start-Sleep`，含复合命令）
// ---------------------------------------------------------------------------

export type SleepHit = { seconds: number; kind: 'sleep' | 'start-sleep'; snippet: string }

const SLEEP_UNIT_SECONDS: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }

/** GNU sleep 的单个时长 token：`240` / `30s` / `0.5m` / `2h`。认不出返回 undefined。 */
function parseGnuSleepToken(token: string): number | undefined {
  const m = /^([0-9]*\.?[0-9]+)([smhd]?)$/i.exec(token.trim())
  if (m === null) return undefined
  const value = Number(m[1])
  if (!Number.isFinite(value) || value < 0) return undefined
  const unit = SLEEP_UNIT_SECONDS[(m[2] ?? '').toLowerCase()]
  if (unit === undefined) return undefined
  return value * unit
}

/** PowerShell `Start-Sleep` 参数：`-Seconds 30` / `-s 30` / `-Milliseconds 30000` / `-m 30000` / 位置参数按秒。 */
function parseStartSleepArgs(args: string): number | undefined {
  const ms = /(?:-milliseconds|-ms|-m)\s+([0-9]*\.?[0-9]+)/i.exec(args)
  if (ms !== null) {
    const value = Number(ms[1])
    return Number.isFinite(value) ? value / 1000 : undefined
  }
  const sec = /(?:-seconds|-s)\s+([0-9]*\.?[0-9]+)/i.exec(args)
  if (sec !== null) {
    const value = Number(sec[1])
    return Number.isFinite(value) ? value : undefined
  }
  const positional = /^\s*([0-9]*\.?[0-9]+)/.exec(args)
  if (positional !== null) {
    const value = Number(positional[1])
    return Number.isFinite(value) ? value : undefined
  }
  return undefined
}

/**
 * 扫一条命令里所有睡眠调用，返回达到阈值的那些。
 * 复合命令（`sleep 240; cd x; tail y`）照样扫到。变量时长、`timeout`、`script_path` 内部、
 * code-mode 里的等待属未覆盖残留，识别不出就放行。
 */
export function scanLongSleeps(command: string, thresholdSeconds = MIN_FOREGROUND_SLEEP_SECONDS): SleepHit[] {
  const hits: SleepHit[] = []
  if (typeof command !== 'string' || command.trim() === '') return hits

  for (const match of command.matchAll(/\bstart-sleep\b([^\n;&|]*)/gi)) {
    const seconds = parseStartSleepArgs(match[1] ?? '')
    if (seconds !== undefined && seconds >= thresholdSeconds) {
      hits.push({ seconds, kind: 'start-sleep', snippet: (match[0] ?? '').trim() })
    }
  }

  for (const match of command.matchAll(/(?<![\w-])sleep\b([^\n;&|]*)/gi)) {
    const args = match[1] ?? ''
    for (const token of args.split(/\s+/)) {
      const seconds = parseGnuSleepToken(token)
      if (seconds === undefined) continue
      if (seconds >= thresholdSeconds) {
        hits.push({ seconds, kind: 'sleep', snippet: `sleep ${token}`.trim() })
        break
      }
    }
  }
  return hits
}

export function findLongSleep(command: string, thresholdSeconds = MIN_FOREGROUND_SLEEP_SECONDS): SleepHit | undefined {
  return scanLongSleeps(command, thresholdSeconds)[0]
}

// ---------------------------------------------------------------------------
// ② 在途转录/台账限流（内存态；进程重启即清空 = 满足「重启后第一次核对放行」）
// ---------------------------------------------------------------------------

export type ThrottleDecision = { allow: true } | { allow: false; lastAt: number }

/** 每个「调用方主会话 + 目标」在窗口内只放行一次读。只记放行时刻，被拒那次不刷新窗口。 */
export class ReadThrottle {
  private readonly last = new Map<string, number>()

  constructor(
    private readonly windowMs: number = READ_THROTTLE_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  check(key: string): ThrottleDecision {
    const at = this.now()
    const previous = this.last.get(key)
    if (previous !== undefined && at - previous < this.windowMs) return { allow: false, lastAt: previous }
    this.last.set(key, at)
    return { allow: true }
  }

  peek(key: string): number | undefined {
    return this.last.get(key)
  }

  reset(): void {
    this.last.clear()
  }
}

// ---------------------------------------------------------------------------
// ③ DSH schedule_create 守卫：在途派单时不接受「下一次触发 ≤10 分钟」的 this_session 定时器
// ---------------------------------------------------------------------------

export type ScheduleArgs = { target?: unknown; rrule?: unknown }
export type ScheduleVerdict = { deny: false } | { deny: true; reason: string }

/** DTSTART → epoch 毫秒。带 `Z` 按 UTC，其余按本机口径 +08:00（中国无夏令时）。 */
export function parseDtstart(rrule: string): number | undefined {
  const m = /DTSTART[^:\n]*:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)/i.exec(rrule)
  if (m === null) return undefined
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number)
  const base = Date.UTC(year, month - 1, day, hour, minute, second)
  if (!Number.isFinite(base)) return undefined
  return m[7].toUpperCase() === 'Z' ? base : base - 8 * 60 * 60 * 1000
}

function freqOf(rrule: string): string {
  const m = /FREQ=([A-Z]+)/i.exec(rrule)
  return m === null ? '' : (m[1] ?? '').toUpperCase()
}

/**
 * 只判形状：target=this_session 且（高频 FREQ=SECONDLY/MINUTELY，或下一次触发（DTSTART）≤ now+窗口）。
 * 是否「在途派单」由调用方叠加判定。
 */
export function scheduleVerdict(args: ScheduleArgs, now: number, windowMs = SCHEDULE_GUARD_WINDOW_MS): ScheduleVerdict {
  if (args?.target === 'new_once' || args?.target === 'new') return { deny: false }
  const rrule = typeof args.rrule === 'string' ? args.rrule : ''
  if (rrule.trim() === '') return { deny: false }
  const freq = freqOf(rrule)
  const highFrequency = freq === 'SECONDLY' || freq === 'MINUTELY'
  const dtstart = parseDtstart(rrule)
  const soon = dtstart !== undefined && dtstart <= now + windowMs
  if (!highFrequency && !soon) return { deny: false }
  const why = highFrequency
    ? `是一条高频规则（FREQ=${freq}），几分钟内就会再触发`
    : '下一次触发在 10 分钟内'
  return {
    deny: true,
    reason:
      `工具调用被拦下：本会话还有在途派单，而这条 this_session 定时器${why}，等于用定时器轮询回执；` +
      '回执会在派出的会话跑完时自动到达，可以改为：结束本轮等回执（没有在途派单时，用户明确要的定时任务照常可建）。',
  }
}

// ---------------------------------------------------------------------------
// 安装：一条 tools/pre-execute 监听器收口 ②③④
// ---------------------------------------------------------------------------

export type GuardDeps = {
  now?: () => number
  ledgerPath?: string
  throttle?: ReadThrottle
  sleepThresholdSeconds?: number
  readWindowMs?: number
  scheduleWindowMs?: number
}

type PreExecuteExec = {
  name?: unknown
  arguments?: unknown
  agent?: { session?: { id?: unknown } }
}
type PreExecuteNext = () => unknown
type DenyResult = { kind: 'deny'; reason: string; info?: Record<string, unknown> }
type PostExecuteExec = {
  name?: unknown
  agent?: { id?: unknown; session?: { id?: unknown } }
}
type PostExecuteResult = { isError?: unknown; value?: unknown }
type PostExecuteNext = () => unknown
type PostDenyResult = { kind: 'block'; feedback: { type: 'text'; text: string }[]; info?: Record<string, unknown> }
/** 宿主 `ctx.jobs` 的只读/终止面；缺服务时按没有 job 可处理。 */
type JobsService = {
  kill?: (id: string, caller?: string, reason?: string) => unknown
  wait?: (id: string, timeoutMs: number, caller?: string) => Promise<unknown>
  remove?: (id: string, caller?: string) => void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function controllerOf(ctx: HostCtx): HostCtx['sessionController'] {
  try {
    if (ctx.sessionController !== undefined && ctx.sessionController !== null) return ctx.sessionController
  } catch {
    /* 真实 cordis 上下文对未 inject 的属性直接访问会抛错，改走 ctx.get */
  }
  try {
    return ctx.get?.('sessionController') as HostCtx['sessionController']
  } catch {
    return undefined
  }
}

async function targetRunning(ctx: HostCtx, sessionId: string): Promise<boolean> {
  const controller = controllerOf(ctx)
  if (typeof controller?.resolveAgent !== 'function') return false
  try {
    const resolved = await controller.resolveAgent(sessionId)
    return (
      isRecord(resolved) &&
      !('error' in resolved) &&
      isRecord(resolved.agent) &&
      (resolved.agent as { status?: unknown }).status === 'running'
    )
  } catch {
    return false
  }
}

// 宿主子代理服务的名字正本在 core（`SUBAGENTS_SERVICE`：`ctx.get('subagents')` 与 `ctx.subagents` 都是它），
// 本文件从那里导入，避免两处各写一份字符串。

/** 一次工作对话身份判定的结果；`via` 记的是哪条依据命中的，便于诊断。 */
export type WorkSessionView = {
  isWorkSession: boolean
  callerSessionId?: string
  /** 命中的被派目标会话 id：调用方本人，或它的子代理树根/父会话链上的工作对话。 */
  workSessionId?: string
  via: 'caller' | 'subagent-root' | 'session-parent' | 'none'
}

type SubagentsService = { rootOf?: (agent: unknown) => unknown }
type AgentsService = { get?: (id: string) => unknown }

function subagentsOf(ctx: HostCtx): SubagentsService | undefined {
  try {
    const direct = (ctx as unknown as Record<string, unknown> | undefined)?.[SUBAGENTS_SERVICE]
    if (direct !== undefined && direct !== null) return direct as SubagentsService
  } catch {
    /* 真实 cordis 上下文对未 inject 的属性直接访问会抛错，改走 ctx.get */
  }
  try {
    const viaGet = ctx?.get?.(SUBAGENTS_SERVICE)
    if (viaGet !== undefined && viaGet !== null) return viaGet as SubagentsService
  } catch {
    /* 服务不可用按没有处理：下面回退到会话 header.parentSession */
  }
  return undefined
}

/** `subagents.rootOf(agent)` 返回活着的根 Agent；调用抛错或没有该服务都返回 undefined。 */
async function subagentRootOf(ctx: HostCtx, agent: unknown): Promise<unknown> {
  const service = subagentsOf(ctx)
  if (typeof service?.rootOf !== 'function') return undefined
  try {
    return await Promise.resolve(service.rootOf(agent))
  } catch {
    return undefined
  }
}

/** 从 Agent / 根 Agent / 纯 id 里取会话 id。 */
function sessionIdOf(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const id = value.trim()
    return id === '' ? undefined : id
  }
  if (!isRecord(value)) return undefined
  for (const candidate of [value.id, isRecord(value.session) ? value.session.id : undefined]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return undefined
}

/** 会话 header（宿主的形状是 `agent.session.header`；兼容 `agent.header`）。 */
function sessionHeaderOf(agent: unknown): Record<string, unknown> | undefined {
  if (!isRecord(agent)) return undefined
  try {
    const session = isRecord(agent.session) ? agent.session : undefined
    const header = session?.header ?? agent.header
    return isRecord(header) ? header : undefined
  } catch {
    return undefined
  }
}

/**
 * 子代理沿 header.parentSession 往上的直接父会话 id。
 * 只认 `origin === 'subagent'` 的会话：普通 fork 没有这个来源，是另一条独立会话，不算工作对话派生。
 */
function subagentParentOf(agent: unknown): string | undefined {
  const header = sessionHeaderOf(agent)
  if (header === undefined || header.origin !== 'subagent') return undefined
  const parent = header.parentSession
  if (typeof parent === 'string' && parent.trim() !== '') return parent.trim()
  return undefined
}

/** 宿主若给了活 Agent 查询服务，就取出祖先 Agent 继续沿 header.parentSession 往上走。 */
function liveAgentOf(ctx: HostCtx, sessionId: string): unknown {
  try {
    const direct = (ctx as unknown as Record<string, unknown> | undefined)?.agents
    const get = (direct as AgentsService | undefined)?.get
    if (typeof get === 'function') return get.call(direct, sessionId)
  } catch {
    /* 直接取不到就改走 ctx.get */
  }
  try {
    const service = ctx?.get?.('agents') as AgentsService | undefined
    const get = service?.get
    if (typeof get === 'function') return get.call(service, sessionId)
  } catch {
    /* 查询不到就只按当前 header 判一层，不扩大成工作对话 */
  }
  return undefined
}

async function parentAgentOf(ctx: HostCtx, parentSessionId: string): Promise<unknown> {
  const live = liveAgentOf(ctx, parentSessionId)
  if (live !== undefined && live !== null) return live
  const controller = controllerOf(ctx)
  if (typeof controller?.resolveAgent !== 'function') return undefined
  try {
    const resolved = await controller.resolveAgent(parentSessionId)
    if (isRecord(resolved) && !('error' in resolved) && isRecord(resolved.agent)) return resolved.agent
  } catch {
    /* 取不到祖先就停下 */
  }
  return undefined
}

/**
 * A 组判据：这次工具调用的调用方算不算「工作对话」。
 *
 * - 调用方会话出现在派送台账的被派目标一侧（`record.sessionId`）→ 工作对话。
 * - 调用方是工作对话派生的子代理：先问宿主 `subagents.rootOf(agent)` 追到子代理树根；
 *   没有这个服务或没追到台账目标时，再沿会话 header 的 `parentSession` 往上找（限 origin: 'subagent'）。
 * - 其余（主 Bot 会话、用户会话、它们派生的子代理）都不是工作对话。
 */
export async function workSessionViewOf(
  ctx: HostCtx,
  exec: unknown,
  opts: { ledgerPath?: string } = {},
): Promise<WorkSessionView> {
  const callerSessionId = dispatcherSessionOf(exec)
  if (callerSessionId === undefined) return { isWorkSession: false, via: 'none' }
  let records: DispatchRecord[]
  try {
    records = await readLedger(opts.ledgerPath ?? defaultLedgerPath())
  } catch {
    return { isWorkSession: false, callerSessionId, via: 'none' }
  }
  const targets = new Set<string>()
  for (const record of records) {
    if (typeof record?.sessionId === 'string' && record.sessionId !== '') targets.add(record.sessionId)
  }
  if (targets.size === 0) return { isWorkSession: false, callerSessionId, via: 'none' }
  if (targets.has(callerSessionId)) {
    return { isWorkSession: true, callerSessionId, workSessionId: callerSessionId, via: 'caller' }
  }

  const callerAgent = isRecord(exec) ? exec.agent : undefined
  const rootId = sessionIdOf(await subagentRootOf(ctx, callerAgent))
  if (rootId !== undefined && rootId !== callerSessionId && targets.has(rootId)) {
    return { isWorkSession: true, callerSessionId, workSessionId: rootId, via: 'subagent-root' }
  }

  // header.parentSession：只沿 origin === 'subagent' 的会话往上走，最多 32 层且防环。
  const seen = new Set<string>([callerSessionId])
  let parentId = subagentParentOf(callerAgent)
  for (let depth = 0; depth < 32 && parentId !== undefined && !seen.has(parentId); depth += 1) {
    if (targets.has(parentId)) {
      return { isWorkSession: true, callerSessionId, workSessionId: parentId, via: 'session-parent' }
    }
    seen.add(parentId)
    parentId = subagentParentOf(await parentAgentOf(ctx, parentId))
  }
  return { isWorkSession: false, callerSessionId, via: 'none' }
}

/** 该调用方名下「未收到终态回执（notifiedAt 缺）+ 目标此刻仍 running」的派单。 */
async function runningInFlightDispatches(
  ctx: HostCtx,
  callerSessionId: string,
  opts: { ledgerPath?: string },
): Promise<DispatchRecord[]> {
  let records: DispatchRecord[]
  try {
    records = await readLedger(opts.ledgerPath ?? defaultLedgerPath())
  } catch {
    return []
  }
  const out: DispatchRecord[] = []
  for (const record of records) {
    if (record.dispatcherSessionId !== callerSessionId) continue
    if (typeof record.notifiedAt === 'number') continue
    if (await targetRunning(ctx, record.sessionId)) out.push(record)
  }
  return out
}

/** 非工作会话请求 run_in_background：直接拒，不看命令文本长短。 */
function nonWorkBackgroundRefusal(): string {
  return (
    '工具调用被拦下：当前会话不是工作对话，不能开后台任务（run_in_background）；' +
    '可以改为：把这条命令放到前台、在本回合内跑完直接看结果；' +
    '确有需要后台跑的长任务，交给工作对话启动，再用 job_output({wait:true}) 取输出。命令没有执行。'
  )
}

/** 非工作会话碰 terminal_open / terminal_send：直接拒，不做 sleep 文本扫描。 */
function nonWorkTerminalRefusal(toolName: string): string {
  const what = toolName === 'terminal_open' ? '打开后台终端（terminal_open）' : '向终端会话写入（terminal_send）'
  return (
    `工具调用被拦下：当前会话不是工作对话，不能${what}；` +
    '可以改为：在当前回合内直接用前台命令完成这一步；需要保留终端会话的长任务，交给工作对话来开。本次调用没有执行。'
  )
}

/** 非工作会话的前台长等待：无条件拦，不看本会话有没有在途派单。 */
function nonWorkSleepRefusal(hit: SleepHit, thresholdSeconds: number): string {
  const seconds = Number.isInteger(hit.seconds) ? String(hit.seconds) : hit.seconds.toFixed(1)
  return (
    `工具调用被拦下：当前会话不是工作对话，而这条命令会在前台等待 ${seconds} 秒（≥${thresholdSeconds} 秒），只会空占当前这一轮；` +
    '可以改为：① 缩短等待，或拆成几步分别执行；' +
    '② 本机长任务交给工作对话，用 run_in_background 启动后再用 job_output({wait:true}) 收口。命令没有执行。'
  )
}

/** 非工作会话的前台命令超时后被工具自动转成后台：拦结果、终止 job，不留下后台任务。 */
function nonWorkPromotedRefusal(): string {
  return (
    '工具调用被拦下：当前会话不是工作对话，前台命令超时后不能转成后台任务（promoted）；' +
    '该后台任务已终止，并按前台超时处理。可以改为：缩短等待，或把长任务交给工作对话用 run_in_background 启动后再用 job_output({wait:true}) 取输出。本次调用没有留下后台任务。'
  )
}

/** 取宿主 job 注册表：直接属性或 ctx.get 都试，取不到就按没有可终止的 job。 */
function jobsOf(ctx: HostCtx): JobsService | undefined {
  try {
    const direct = (ctx as unknown as Record<string, unknown> | undefined)?.jobs
    if (direct !== undefined && direct !== null) return direct as JobsService
  } catch {
    /* 未 inject 的服务直接访问可能抛错，改走 ctx.get */
  }
  try {
    return ctx.get?.('jobs') as JobsService | undefined
  } catch {
    return undefined
  }
}

/** 非工作会话的 promoted/background job：先 kill、再以 live wait 收结算（避免 tool-jobs 通知），最后移除记录。 */
async function stopNonWorkJob(ctx: HostCtx, jobId: string, owner: string | undefined): Promise<void> {
  const jobs = jobsOf(ctx)
  if (jobs === undefined) return
  try {
    jobs.kill?.(jobId, owner, 'non-work session cannot keep a background job')
  } catch {
    /* 已经结束的 job 不需要再 kill */
  }
  try {
    await jobs.wait?.(jobId, NON_WORK_JOB_STOP_TIMEOUT_MS, owner)
  } catch {
    /* 未知/已移除的 job 没有可等待的结算 */
  }
  try {
    jobs.remove?.(jobId, owner)
  } catch {
    /* 仍 live 或已移除：保留原结果由 block 文案兜底 */
  }
}

function readThrottleNotice(target: string): string {
  return (
    `工具调用被拦下：目标会话 ${target} 仍在运行、这一单还没收到终态回执，且 10 分钟内已经读过一次；` +
    '回执会在它跑完时自动到达，可以改为：结束本轮等回执；确实还要再读时，用 read_session_transcript 并带上 full: true——full 只绕过在途限流，不改变返回条数或截断；要更多内容请用更大的 last（1..200）。'
  )
}

function listThrottleNotice(): string {
  return (
    '工具调用被拦下：本会话还有在途派单、还没收到终态回执，且 10 分钟内已经列过一次；' +
    '回执会自动到达，可以改为：结束本轮等回执；确实还要再列时，用 list_dispatched_sessions 并带上 full: true——full 只绕过在途限流，不改变返回内容；要看更多请调大 limit（1..20），或用 all: true 列全量。'
  )
}

/** 挂上 `tools/pre-execute`；ctx 没有 `on`（或宿主不支持该事件）就什么都不挂，不让插件加载失败。 */
export function installToolGuards(ctx: HostCtx, deps: GuardDeps = {}): void {
  const on = (ctx as unknown as {
    on?: (name: string, handler: (exec: PreExecuteExec, next: PreExecuteNext) => unknown) => void
  }).on
  if (typeof on !== 'function') return

  const now = deps.now ?? (() => Date.now())
  const threshold = deps.sleepThresholdSeconds ?? MIN_FOREGROUND_SLEEP_SECONDS
  const throttle = deps.throttle ?? new ReadThrottle(deps.readWindowMs ?? READ_THROTTLE_WINDOW_MS, now)
  const ledgerOpts = { ledgerPath: deps.ledgerPath }
  // 同一次调用的 pre/post 共用这份身份判定：post-execute 不必再读一次台账，
  // 拿到 promoted 结果后可立即终止 job，缩小它在这段空隙里自然结束的窗口。
  const workViews = new WeakMap<object, boolean>()
  const GUARDED_TOOLS: ReadonlySet<string> = new Set([
    ...SHELL_TOOLS,
    ...TERMINAL_TOOLS,
    'schedule_create',
    'read_session_transcript',
    'list_dispatched_sessions',
  ])

  on.call(ctx, 'tools/pre-execute', async (exec, next) => {
    try {
      const toolName = typeof exec?.name === 'string' ? exec.name : ''
      if (!GUARDED_TOOLS.has(toolName)) return next()
      const caller = dispatcherSessionOf(exec)
      // 没有调用方上下文无法归属，放行。
      if (caller === undefined) return next()

      // A 组：终端入口只给工作对话；非工作会话直接拒，不看参数、不做 sleep 扫描。
      if (TERMINAL_TOOLS.has(toolName)) {
        const view = await workSessionViewOf(ctx, exec, ledgerOpts)
        if (view.isWorkSession) return next()
        const denial: DenyResult = {
          kind: 'deny',
          reason: nonWorkTerminalRefusal(toolName),
          info: { name: NON_WORK_TERMINAL_KIND, code: NON_WORK_TERMINAL_KIND, tool: toolName },
        }
        return denial
      }

      if (SHELL_TOOLS.has(toolName)) {
        const args = isRecord(exec.arguments) ? exec.arguments : {}
        // A 组：先判一次调用方身份，缓存给 post-execute；普通前台调用也走这一处。
        const view = await workSessionViewOf(ctx, exec, ledgerOpts)
        if (isRecord(exec)) workViews.set(exec, view.isWorkSession)
        // 非工作会话的 run_in_background 直接拒；工作对话照旧放行（含 script_path 的后台活）。
        if (args.run_in_background === true) {
          if (view.isWorkSession) return next()
          const denial: DenyResult = {
            kind: 'deny',
            reason: nonWorkBackgroundRefusal(),
            info: { name: NON_WORK_BACKGROUND_KIND, code: NON_WORK_BACKGROUND_KIND },
          }
          return denial
        }
        // script_path 内部、code-mode 的等待不在命令文本里，属未覆盖残留：不扫、放行。
        if (typeof args.script_path === 'string' && args.script_path.trim() !== '') return next()
        if (typeof args.command !== 'string') return next()
        const hit = findLongSleep(args.command, threshold)
        if (hit === undefined) return next()
        // A 组：非工作会话的前台长等待无条件拦，不看有没有在途派单；工作对话放行。
        if (view.isWorkSession) return next()
        const denial: DenyResult = {
          kind: 'deny',
          reason: nonWorkSleepRefusal(hit, threshold),
          info: { name: NON_WORK_FOREGROUND_SLEEP_KIND, code: NON_WORK_FOREGROUND_SLEEP_KIND, seconds: hit.seconds },
        }
        return denial
      }

      if (toolName === 'schedule_create') {
        const running = await runningInFlightDispatches(ctx, caller, ledgerOpts)
        if (running.length === 0) return next()
        const verdict = scheduleVerdict(
          isRecord(exec.arguments) ? exec.arguments : {},
          now(),
          deps.scheduleWindowMs ?? SCHEDULE_GUARD_WINDOW_MS,
        )
        if (!verdict.deny) return next()
        const denial: DenyResult = {
          kind: 'deny',
          reason: verdict.reason,
          info: { name: SCHEDULE_GUARD_KIND, code: SCHEDULE_GUARD_KIND },
        }
        return denial
      }

      if (toolName === 'read_session_transcript') {
        const args = isRecord(exec.arguments) ? exec.arguments : {}
        if (args.full === true) return next()
        const target = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
        if (target === '') return next()
        let record: DispatchRecord | undefined
        try {
          record = (await readLedger(ledgerOpts.ledgerPath ?? defaultLedgerPath())).find(item => item.sessionId === target)
        } catch {
          return next()
        }
        // 不是本插件派出的单、或终态回执已到、或目标已 idle —— 都放行。
        if (record === undefined || typeof record.notifiedAt === 'number') return next()
        if (!(await targetRunning(ctx, target))) return next()
        const decision = throttle.check(`read|${caller}|${target}`)
        if (decision.allow) return next()
        const denial: DenyResult = {
          kind: 'deny',
          reason: readThrottleNotice(target),
          info: { name: THROTTLE_NOTICE_KIND, code: THROTTLE_NOTICE_KIND, lastReadAt: decision.lastAt },
        }
        return denial
      }

      if (toolName === 'list_dispatched_sessions') {
        const args = isRecord(exec.arguments) ? exec.arguments : {}
        if (args.full === true) return next()
        const running = await runningInFlightDispatches(ctx, caller, ledgerOpts)
        if (running.length === 0) return next()
        const decision = throttle.check(`list|${caller}`)
        if (decision.allow) return next()
        const denial: DenyResult = {
          kind: 'deny',
          reason: listThrottleNotice(),
          info: { name: THROTTLE_NOTICE_KIND, code: THROTTLE_NOTICE_KIND, lastReadAt: decision.lastAt },
        }
        return denial
      }

      return next()
    } catch {
      // 守卫自身出错绝不能挡住任何无关工具调用：一律放行。
      return next()
    }
  })

  // 兜底：宿主 shell 工具自动把超时前台命令转成后台（ops_bash 没有配置开关）。
  // 非工作会话拿到 promoted/background 结果时立即终止并移除该 job，再把结果改成拦截。
  const onPost = (ctx as unknown as {
    on?: (name: string, handler: (exec: PostExecuteExec, result: PostExecuteResult, next: PostExecuteNext) => unknown) => void
  }).on
  if (typeof onPost !== 'function') return
  onPost.call(ctx, 'tools/post-execute', async (exec, result, next) => {
    let denial: PostDenyResult | undefined
    try {
      const toolName = typeof exec?.name === 'string' ? exec.name : ''
      if (!SHELL_TOOLS.has(toolName)) return next()
      if (!isRecord(result) || result.isError === true) return next()
      const value = isRecord(result.value) ? result.value : undefined
      const kind = value === undefined || typeof value.kind !== 'string' ? '' : value.kind
      if (kind !== 'promoted' && kind !== 'background') return next()
      const caller = dispatcherSessionOf(exec)
      if (caller === undefined) return next()
      const cached = isRecord(exec) ? workViews.get(exec) : undefined
      const isWorkSession = cached ?? (await workSessionViewOf(ctx, exec, ledgerOpts)).isWorkSession
      if (isWorkSession) return next()
      const agentId = (exec as unknown as { agent?: { id?: unknown } }).agent?.id
      const owner = typeof agentId === 'string' && agentId.trim() !== '' ? agentId.trim() : caller
      const rawJobId = value === undefined ? undefined : value.jobId
      const jobId = typeof rawJobId === 'string' && rawJobId.trim() !== '' ? rawJobId.trim() : undefined
      if (jobId !== undefined) await stopNonWorkJob(ctx, jobId, owner)
      denial = {
        kind: 'block',
        feedback: [{ type: 'text', text: kind === 'background' ? nonWorkBackgroundRefusal() : nonWorkPromotedRefusal() }],
        info: {
          name: NON_WORK_BACKGROUND_KIND,
          code: NON_WORK_BACKGROUND_KIND,
          tool: toolName,
          resultKind: kind,
          ...(jobId === undefined ? {} : { jobId }),
        },
      }
    } catch {
      // 判据自身出错不能把已经返回的结果改成失败；没有明确 denial 就原样放行。
      return next()
    }
    return denial ?? next()
  })
}
