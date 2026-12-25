// 工具/宿主层四项通用防呆：任何通过本插件派过工作会话的调用方会话都受保护。
//
// 全部挂在宿主的 `tools/pre-execute` 事件上：只在工具调用事件上做机械检查，
// 不新增后台轮询、不常驻扫描。
//
// 判定只看本插件自己的派送台账：调用方名下还有「未收到终态回执、且目标仍在跑」的派单时，
// 才拦前台长 sleep、短定时器轮询与在途读限流。没有在途派单的会话一律放行；
// 不读任何外部身份文件，派单方是普通会话还是 Bot 主会话都一样。
//
// 文案口径：拒绝统一为中性中文「工具调用被拦下：<事实>；可以改为：<出路>」，
// 不出现英文第一人称，也不另起消息、不加头像/名称/颜色。
import type { DispatchRecord, HostCtx } from './core'
import { defaultLedgerPath, dispatcherSessionOf, readLedger } from './core'

/** shell 类工具里值得查睡眠时长的：任务点名的三个。 */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['ops_bash', 'pwsh', 'bash'])

/** 单个睡眠时长达到这个秒数（含）就算「前台长 sleep」，有在途派单时拦。 */
export const MIN_FOREGROUND_SLEEP_SECONDS = 20

/** 在途转录/台账限流窗口：同一目标 10 分钟内只放行第一次读。 */
export const READ_THROTTLE_WINDOW_MS = 10 * 60 * 1000

/** schedule 守卫看「下一次触发是否 ≤ 10 分钟」。 */
export const SCHEDULE_GUARD_WINDOW_MS = 10 * 60 * 1000

export const THROTTLE_NOTICE_KIND = 'IN_FLIGHT_READ_THROTTLED'
export const SCHEDULE_GUARD_KIND = 'IN_FLIGHT_SCHEDULE_TIMER'
export const FOREGROUND_SLEEP_KIND = 'IN_FLIGHT_FOREGROUND_SLEEP'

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

function sleepRefusal(hit: SleepHit, thresholdSeconds: number): string {
  const seconds = Number.isInteger(hit.seconds) ? String(hit.seconds) : hit.seconds.toFixed(1)
  return (
    `工具调用被拦下：本会话还有在途派单，而这条命令会在前台等待 ${seconds} 秒（≥${thresholdSeconds} 秒），只会占用当前这一轮；` +
    '可以改为：① 先结束本轮等回执（派出的会话跑完时回执会自动到达）；' +
    '② 本机长任务用 run_in_background 启动，再用 job_output({wait:true}) 收口；' +
    '③ 确实要同步等待，就先等在途派单结束或取消它。命令没有执行。'
  )
}

function readThrottleNotice(target: string): string {
  return (
    `工具调用被拦下：目标会话 ${target} 仍在运行、这一单还没收到终态回执，且 10 分钟内已经读过一次；` +
    '回执会在它跑完时自动到达，可以改为：结束本轮等回执；用户明确要求看全文时，用 read_session_transcript 并带上 full: true。'
  )
}

function listThrottleNotice(): string {
  return (
    '工具调用被拦下：本会话还有在途派单、还没收到终态回执，且 10 分钟内已经列过一次；' +
    '回执会自动到达，可以改为：结束本轮等回执；用户明确要求时，用 list_dispatched_sessions 并带上 full: true。'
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
  const GUARDED_TOOLS: ReadonlySet<string> = new Set([
    ...SHELL_TOOLS,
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

      if (SHELL_TOOLS.has(toolName)) {
        const args = isRecord(exec.arguments) ? exec.arguments : undefined
        if (args === undefined) return next()
        // script_path 内部、code-mode 的等待不在命令文本里，属未覆盖残留：不扫、放行。
        if (typeof args.script_path === 'string' && args.script_path.trim() !== '') return next()
        if (typeof args.command !== 'string') return next()
        const hit = findLongSleep(args.command, threshold)
        if (hit === undefined) return next()
        // 只有本会话确有在途派单（未收到终态回执且目标仍在跑）时才拦；普通会话的长等待不归这里管。
        const running = await runningInFlightDispatches(ctx, caller, ledgerOpts)
        if (running.length === 0) return next()
        const denial: DenyResult = {
          kind: 'deny',
          reason: sleepRefusal(hit, threshold),
          info: { name: FOREGROUND_SLEEP_KIND, code: FOREGROUND_SLEEP_KIND, seconds: hit.seconds },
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
}
