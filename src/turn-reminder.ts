// 派单对话单轮运行超时提醒（0.19.0，用户 2026-12-27 拍板）。
//
// 对象：Bot 自己的当前会话（派单对话）——由可选 DSBot 身份行的 isCurrentBotSession 判定，
// 只认 bots[*].sessionId，不认旧 segments。工作会话（本插件派送台账的目标）、它们的子代理、
// 普通用户会话都不在 Bot 当前会话集合里；若某个 Bot 当前会话同时出现在派送台账目标侧，也排除。
//
// 计时：turn/start 记开始，按墙钟到点触发一次；同一轮只提醒一次，turn/end 清掉；下一轮重新计。
// 每个在跑的合格 Bot 会话只挂一个 unref 计时器；不轮询、不扫描、不额外调用模型。
//
// 动作：只调用现有会话通道 sessionController.prompt(mode:'steer') 向正在跑的这一轮插一句固定提醒。
// 文案只讲收尾策略：判断、汇报或几步内能安全收尾的直接做完给结果；执行类不再开新排查；做不完写简短 handoff 交工作会话。
// 不调用 cancel / stop / archive / 权限写入，不打断工具调用；提醒文本只用当次配置阈值。
// 宿主重启会丢失内存中的计时：不为此落盘或轮询，正在跑的那一轮重启后不补提醒。
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { loadLaunchConfig, type LaunchConfig } from './config'
import {
  WORKSESSION_IDENTITY_SERVICE,
  defaultLedgerPath,
  readLedger,
  resolveServices,
  type HostCtx,
  type WorksessionIdentity,
} from './core'

/** 注入 steer 提醒时给宿主 prompt 的单次等待上限：本地调用，10 秒是上限而非预期耗时。 */
export const TURN_REMINDER_PROMPT_TIMEOUT_MS = 10_000
/** 挂在 ctx.effect 上的标签，便于宿主诊断插件持有的清理项。 */
export const TURN_REMINDER_EFFECT_LABEL = 'dsh-worksession-create: turn timeout reminder'

export type TurnReminderSession = { id?: unknown }
export type TurnReminderEvent = { type?: unknown; data?: { turn?: unknown } } | undefined
export type TimerHandle = unknown

export type TurnReminderDeps = {
  now?: () => number
  setTimer?: (fn: () => void | Promise<void>, ms: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
  /** 缺省每次 turn/start 现读 launch-options.json：UI 改了阈值，下一轮开始生效。 */
  configOf?: () => Pick<LaunchConfig, 'turnTimeoutMinutes'>
  /** 缺省惰性取 ctx.get('worksession-identity')：与回执同一份身份服务，不另读 Bot 状态。 */
  identityOf?: () => WorksessionIdentity | undefined
  /** 缺省惰性取 resolveServices(ctx).sessionController：复用现有会话通道。 */
  controllerOf?: () => HostCtx['sessionController'] | undefined
  /** 工作会话判定用的派送台账；缺省按环境变量/DSH_HOME 算，与守卫同一份台账。 */
  ledgerPath?: string
  env?: Record<string, string | undefined>
  home?: string
  log?: (line: string) => void
}

export type TurnReminderPending = {
  sessionId: string
  turn?: number
  minutes: number
  dueAt: number
  /** 本轮已经触发过提醒（还没收到 turn/end 时仍留在这里，便于诊断；不会再排第二个计时器）。 */
  fired: boolean
}

export type TurnReminder = {
  /** 宿主 session/event 入口：ctx.on('session/event', (session, event) => …) 的两个实参直接喂进来。 */
  onEvent: (session: unknown, event: unknown) => Promise<void>
  /** 摘掉这个实例排下的全部计时器并中止在途的提醒请求；不落盘、不改会话状态。 */
  dispose: () => void
  /** 测试与诊断用：此刻仍记着的轮次（含已触发、等 turn/end 的）。 */
  pending: () => TurnReminderPending[]
}

type TurnState = {
  turn?: number
  minutes: number
  startedAt: number
  dueAt: number
  fired: boolean
  cancelled: boolean
  timer?: TimerHandle
  abort?: AbortController
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function unrefHandle(handle: TimerHandle): void {
  try {
    ;(handle as { unref?: () => void } | undefined)?.unref?.()
  } catch {
    /* 某些测试替身没有 unref：计时器仍会触发，只是不保证不拦退出。 */
  }
}

/** 缺省排程：setTimeout 并 unref，不阻塞宿主退出；测试可直接验证真实句柄的 hasRef()。 */
export function scheduleUnrefTimer(fn: () => void | Promise<void>, ms: number): TimerHandle {
  const handle = setTimeout(() => { void fn() }, ms)
  unrefHandle(handle)
  return handle
}

/** 缺省清计时器：与 scheduleUnrefTimer 配对。 */
export function cancelScheduledTimer(handle: TimerHandle): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

/** 提醒正文：分钟数来自当次配置，不在文案里写死默认阈值；只给收尾/交棒策略，不是停手命令。 */
export function turnTimeoutReminderText(minutes: number): string {
  return '[单轮运行超时提醒] 本轮已连续运行超过 ' + minutes + ' 分钟。' +
    '先看当前在做什么：如果只是判断、汇报，或几步内能安全收尾，就直接做完并给出结果。' +
    '如果是执行、探查、调试、长时间测试这类会越做越大的工作，就不要再开新的排查、测试或长命令；能做完就做完，做不完就如实说没做完、在本轮停下收尾。' +
    '停下时写一份简短 handoff（已完成到哪、证据与文件路径、卡在哪、下一步动作和约束），交给工作会话继续：已有对应工作会话用 session_message 续投，没有就用 create_session 新建；交完结束本轮。' +
    '这只是提醒：不会自动停止或取消本轮，也不打断正在进行的工具调用。'
}

export function createTurnReminder(deps: TurnReminderDeps = {}): TurnReminder {
  const now = deps.now ?? (() => Date.now())
  const setTimer = deps.setTimer ?? scheduleUnrefTimer
  const clearTimer = deps.clearTimer ?? cancelScheduledTimer
  const log = deps.log ?? ((line: string) => console.warn('[dsh-worksession-create] ' + line))
  const configOf = deps.configOf ?? (() => loadLaunchConfig({ env: deps.env, home: deps.home }))
  const identityOf = deps.identityOf ?? (() => undefined)
  const controllerOf = deps.controllerOf ?? (() => undefined)
  const active = new Map<string, TurnState>()
  let disposed = false

  function isCurrentBotSession(sessionId: string, state: TurnState): boolean {
    if (disposed || state.cancelled || active.get(sessionId) !== state) return false
    try {
      const identity = identityOf()
      return typeof identity?.isCurrentBotSession === 'function' && identity.isCurrentBotSession(sessionId) === true
    } catch {
      return false
    }
  }

  async function isWorkLedgerTarget(sessionId: string): Promise<boolean> {
    const path = deps.ledgerPath ?? defaultLedgerPath(deps.env ?? process.env, deps.home ?? homedir())
    const records = await readLedger(path)
    return records.some(record => record.sessionId === sessionId)
  }

  function drop(sessionId: string, state: TurnState): void {
    state.cancelled = true
    if (state.timer !== undefined) {
      clearTimer(state.timer)
      state.timer = undefined
    }
    if (active.get(sessionId) === state) active.delete(sessionId)
  }

  function cancel(sessionId: string): void {
    const state = active.get(sessionId)
    if (state === undefined) return
    drop(sessionId, state)
    state.abort?.abort()
  }

  async function fire(sessionId: string, state: TurnState): Promise<void> {
    if (disposed || state.cancelled || state.fired || active.get(sessionId) !== state) return
    // 先记「本轮已提醒」：即使宿主拒收/抛错，同一轮也不重试、不重复插话；下一轮 turn/start 重新计。
    state.fired = true
    state.timer = undefined
    try {
      // 到点前再核一次身份与工作会话：Bot 当前会话可能在计时期间切走，台账也可能新增了这一单。
      if (!isCurrentBotSession(sessionId, state)) return
      if (await isWorkLedgerTarget(sessionId)) return
      if (disposed || state.cancelled || active.get(sessionId) !== state) return
      const controller = controllerOf()
      if (controller === undefined || typeof controller.prompt !== 'function') {
        log('turn timeout reminder for ' + sessionId + ' was not sent: this harness has no sessionController.prompt.')
        return
      }
      // 宿主 prompt(mode:'steer') 对 idle 会话也会受理并起新 turn：先只读 resolveAgent 确认目标此刻确实 running，
      // 报 idle、认不出的状态、取不到或查询抛错都不投——提醒只插进正在跑的那一轮，不把 idle 会话叫醒。
      let status: unknown
      try {
        const resolved = typeof controller.resolveAgent === 'function' ? await controller.resolveAgent(sessionId) : undefined
        status = resolved?.agent?.status
      } catch (error) {
        if (!disposed && !state.cancelled) {
          log('turn timeout reminder for ' + sessionId + ' was not sent: could not confirm the target is running (' + reasonOf(error) + ').')
        }
        return
      }
      if (disposed || state.cancelled || active.get(sessionId) !== state) return
      if (status !== 'running') {
        if (!disposed && !state.cancelled) {
          log('turn timeout reminder for ' + sessionId + ' was skipped: the target is not running (' + (status === undefined ? 'status unreported' : String(status)) + ').')
        }
        return
      }
      const abort = new AbortController()
      state.abort = abort
      const timeout = AbortSignal.timeout(TURN_REMINDER_PROMPT_TIMEOUT_MS)
      const anySignal = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
      const signal = typeof anySignal === 'function' ? anySignal.call(AbortSignal, [abort.signal, timeout]) : timeout
      // 宿主成功返回 { accepted: true }（拒收/失败一律抛错，走 catch）；不把返回对象当作额外的业务判定。
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId,
          mode: 'steer',
          content: [{ type: 'text', text: turnTimeoutReminderText(state.minutes) }],
        },
        signal,
      )
    } catch (error) {
      if (!disposed && !state.cancelled) {
        log('turn timeout reminder for ' + sessionId + ' could not be delivered (' + reasonOf(error) + '); it will not be retried in this turn.')
      }
    } finally {
      state.abort = undefined
    }
  }

  async function handleEvent(session: unknown, event: unknown): Promise<void> {
    if (disposed) return
    const sessionId = typeof (session as TurnReminderSession | undefined)?.id === 'string' ? (session as { id: string }).id : ''
    if (sessionId === '') return
    const payload = event as TurnReminderEvent
    const type = payload?.type
    if (type === 'turn/end') {
      // turn/end 一定清：已排的计时器作废，在途的提醒请求也中止；同一轮不会再有第二次。
      cancel(sessionId)
      return
    }
    if (type !== 'turn/start') return
    const turn = typeof payload?.data?.turn === 'number' && Number.isFinite(payload.data.turn) ? payload.data.turn : undefined

    // 宿主一次 turn/start 只发一次；重复的同一轮开始事件不重置计时，保证同一轮只提醒一次。
    const previous = active.get(sessionId)
    if (previous !== undefined && !previous.cancelled) {
      if (turn !== undefined && previous.turn === turn) return
      drop(sessionId, previous)
      previous.abort?.abort()
    }

    const state: TurnState = {
      ...(turn === undefined ? {} : { turn }),
      minutes: 0,
      startedAt: now(),
      dueAt: 0,
      fired: false,
      cancelled: false,
    }
    active.set(sessionId, state)

    // 1) 先读当次阈值：关闭（0 或空串）时连 Bot 状态文件与台账都不读，直接不挂计时器。
    let minutes: number | ''
    try {
      minutes = configOf().turnTimeoutMinutes
    } catch (error) {
      drop(sessionId, state)
      log('turn timeout reminder could not read launch-options.json (' + reasonOf(error) + '); no reminder is scheduled for ' + sessionId + '.')
      return
    }
    if (minutes === '' || minutes === 0) {
      drop(sessionId, state)
      return
    }
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) {
      drop(sessionId, state)
      log('turn timeout reminder ignored an invalid threshold for ' + sessionId + '; expected non-negative minutes or blank.')
      return
    }

    // 2) 先排除本插件派送台账里的工作对话（含工作台账里的目标）。台账读缓存只是 stat，比读 Bot 状态廉价；
    //    工作会话在身份判定前就被挡掉。台账读不出时宁可不提醒并记一行声。
    let workTarget = false
    try {
      workTarget = await isWorkLedgerTarget(sessionId)
    } catch (error) {
      if (!disposed && active.get(sessionId) === state) {
        drop(sessionId, state)
        log('turn timeout reminder skipped for ' + sessionId + ': the dispatch ledger could not be read (' + reasonOf(error) + ').')
      }
      return
    }
    if (disposed || state.cancelled || active.get(sessionId) !== state) return
    if (workTarget) {
      drop(sessionId, state)
      return
    }

    // 3) 只认 Bot 自己的当前会话：工作会话、子代理、普通用户会话在这里被挡掉；到点前还会再核一次。
    if (!isCurrentBotSession(sessionId, state)) {
      drop(sessionId, state)
      return
    }

    // 4) 每个在跑的合格 Bot 会话只排一个 unref 计时器；延迟按本次阈值（分钟→毫秒）与已过去的时间算。
    const delayMs = Math.max(1, Math.round(minutes * 60_000))
    state.minutes = minutes
    state.dueAt = state.startedAt + delayMs
    const remaining = Math.max(0, state.dueAt - now())
    try {
      const handle = setTimer(() => {
        state.timer = undefined
        return fire(sessionId, state)
      }, remaining)
      if (state.cancelled || disposed || active.get(sessionId) !== state) {
        clearTimer(handle)
        return
      }
      state.timer = handle
      // 缺省排程 scheduleUnrefTimer 已自行 unref；注入的 setTimer 由这里统一 unref，保证任何句柄都不拦宿主退出。
      if (deps.setTimer !== undefined) unrefHandle(handle)
    } catch (error) {
      drop(sessionId, state)
      log('turn timeout reminder could not be scheduled for ' + sessionId + ' (' + reasonOf(error) + ').')
    }
  }

  return {
    async onEvent(session, event) {
      try {
        await handleEvent(session, event)
      } catch (error) {
        // 监听器住在一个没人接返回值的宿主事件面上：异常不许穿透，也不许静默。
        log('a session event could not be handled by the turn timeout reminder (' + reasonOf(error) + ').')
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const state of active.values()) {
        state.cancelled = true
        if (state.timer !== undefined) {
          clearTimer(state.timer)
          state.timer = undefined
        }
        state.abort?.abort()
      }
      active.clear()
    },
    pending() {
      return [...active.entries()]
        .filter(([, state]) => !state.cancelled && state.minutes > 0)
        .map(([sessionId, state]) => ({
          sessionId,
          ...(state.turn === undefined ? {} : { turn: state.turn }),
          minutes: state.minutes,
          dueAt: state.dueAt,
          fired: state.fired,
        }))
    },
  }
}

/** 挂到宿主 session/event 上，并随插件 fiber 卸载清理监听器与计时器。宿主没有 on 时返回 undefined。 */
export function installTurnReminder(ctx: HostCtx, opts: TurnReminderDeps = {}): TurnReminder | undefined {
  const on = ctx?.on
  if (typeof on !== 'function') {
    console.warn('[dsh-worksession-create] this harness context has no on hook, so the turn timeout reminder cannot watch turns; the four tools still work.')
    return undefined
  }
  const reminder = createTurnReminder({
    ...opts,
    controllerOf: opts.controllerOf ?? (() => resolveServices(ctx).sessionController),
    identityOf: opts.identityOf ?? (() => {
      try {
        return ctx.get?.(WORKSESSION_IDENTITY_SERVICE) as WorksessionIdentity | undefined
      } catch {
        return undefined
      }
    }),
  })
  let removeListener: (() => void) | undefined
  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    reminder.dispose()
    try {
      removeListener?.()
    } catch {
      /* 宿主已把监听器随 fiber 摘掉：清理是幂等的。 */
    }
  }
  const attach = (): void => {
    const disposer = (on as (name: string, handler: (session: unknown, event: unknown) => void) => unknown).call(
      ctx,
      'session/event',
      (session: unknown, event: unknown) => { void reminder.onEvent(session, event) },
    )
    if (typeof disposer === 'function') removeListener = disposer as () => void
  }
  const effect = (ctx as unknown as { effect?: (execute: () => () => void, label?: string) => unknown }).effect
  try {
    if (typeof effect === 'function') {
      // 与 cordis-plugin-timer 同款：ctx.effect 归当前插件 fiber 所有；插件卸载/热重载时执行 cleanup。
      effect.call(ctx, () => {
        attach()
        return cleanup
      }, TURN_REMINDER_EFFECT_LABEL)
    } else {
      // 没有 effect 的极简 ctx（部分单测/老宿主）：监听器仍由 ctx.on 的返回 disposer 自管，调用方可用返回句柄 dispose。
      attach()
    }
  } catch (error) {
    cleanup()
    console.warn('[dsh-worksession-create] the turn timeout reminder could not be attached (' + reasonOf(error) + '); it is not active.')
    return undefined
  }
  // 返回句柄的 dispose 同时做 fiber 清理（摘监听器 + 清计时器 + 中止在途请求）；effect 卸载走同一个幂等 cleanup。
  return {
    onEvent: reminder.onEvent,
    pending: reminder.pending,
    dispose: cleanup,
  }
}
