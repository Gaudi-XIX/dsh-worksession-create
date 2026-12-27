// 可选的 DSBot 身份解析子模块：实现核心的 `worksession-identity` 四方法。仅当本机存在 DSBot 状态文件时挂载。
//
// 逐字复刻旧核心 be42e37 的三个解析器，并补一个「是否 Bot 当前会话」判定供单轮超时提醒守门：
//   - resolveReturnTarget   ← resolveReturnTo
//   - resolveDispatchingBot ← resolveBotOfSession
//   - resolveReceiptTarget  ← resolveDispatcherTarget（四层降级）
//   - isCurrentBotSession   ← bot-state.isMainBotSession（只看 bots[*].sessionId，不含旧 segments）
// 契约：四方法全部**永不抛**；解析不出返回 undefined / false。
//
// 回执记录里 Bot 身份两个键都读：
//   - `dispatcherRef`：核心新写的**不透明字符串**（核心只写不解析，适配层把 botId 塞进去）。
//   - `dispatcherBotId`：老台账字段（数据字段级兼容，非数据路径双读）。
import {
  botNameOf,
  currentSessionOf,
  defaultBotStatePath,
  isMainBotSession,
  readBotState,
  resolveBotOfSession,
  type BotStateOpts,
} from '../bot-state'
import type { DispatchRecord, ReceiptTarget } from '../core'

export type ReturnTarget = { sessionId: string; botId?: string; botName?: string }
export type DispatchingBot = { botId: string; botName: string }

/** 回执记录里本文件要读的两处身份字段（兼容老账 `dispatcherBotId`）。 */
export type ReceiptRecordLike = {
  dispatcherSessionId?: unknown
  dispatcherRef?: unknown
  dispatcherBotId?: unknown
}

export class IdentityResolver {
  constructor(private readonly opts: BotStateOpts = {}) {}

  private statePath(): string {
    return this.opts.botStatePath ?? defaultBotStatePath(this.opts.env, this.opts.home)
  }

  /**
   * return_to 原值 → 目标会话。先扫 bots[*]（id/name/role/sessionId/aliases，大小写不敏感），
   * 命中取该 Bot 当前 sessionId；未命中且以 `session-` 开头则按字面返回；否则 undefined。
   */
  resolveReturnTarget(ref: string): ReturnTarget | undefined {
    const trimmed = (ref ?? '').trim()
    if (trimmed === '') return undefined
    const state = readBotState(this.statePath())
    if (state !== undefined) {
      const lower = trimmed.toLowerCase()
      for (const [id, bot] of Object.entries(state.bots)) {
        const name = typeof bot?.name === 'string' ? bot.name : ''
        const role = typeof bot?.role === 'string' ? bot.role : ''
        const aliases = Array.isArray(bot?.aliases) ? bot.aliases : []
        const matches =
          id.toLowerCase() === lower ||
          name.toLowerCase() === lower ||
          role.toLowerCase() === lower ||
          currentSessionOf(bot).toLowerCase() === lower ||
          aliases.some(alias => typeof alias === 'string' && alias.toLowerCase() === lower)
        if (matches) {
          const idStr = typeof bot?.id === 'string' ? bot.id : ''
          const targetSession = currentSessionOf(bot) || idStr || id
          return { sessionId: targetSession, botName: name || id, botId: id }
        }
      }
    }
    if (trimmed.startsWith('session-')) return { sessionId: trimmed }
    return undefined
  }

  /** 会话 id → 派单那个 Bot（current 优先，segments 唯一命中才认）。 */
  resolveDispatchingBot(sessionId: string): DispatchingBot | undefined {
    const found = resolveBotOfSession(sessionId, this.opts)
    if (found === undefined) return undefined
    return { botId: found.botId, botName: found.botName }
  }

  /**
   * 这个会话是不是某个 Bot 此刻的主会话（bots[*].sessionId）。
   * 只认当前会话，不认旧 segments、工作会话或普通用户会话；状态读不出/坏掉一律 false（fail-open，不抛）。
   */
  isCurrentBotSession(sessionId: string): boolean {
    return isMainBotSession(sessionId, this.opts)
  }

  /**
   * 台账行 → 投递目标，四层依次降级，每层失败都往下走、不抛：
   * ① dispatcherRef（兼容老账 dispatcherBotId）→ 该 Bot 此刻 sessionId；
   * ② 反查 bots[*].sessionId == 台账 id；
   * ③ 反查 bots[*].segments[].sessionId（唯一命中才认）；
   * ④ 都不中 → 台账 id（legacy，非权威）。
   */
  resolveReceiptTarget(record: ReceiptRecordLike): ReceiptTarget {
    const ledgerId = typeof record?.dispatcherSessionId === 'string' ? record.dispatcherSessionId : ''
    const refValue = typeof record?.dispatcherRef === 'string' ? record.dispatcherRef : ''
    const legacyValue = typeof record?.dispatcherBotId === 'string' ? record.dispatcherBotId : ''
    const recordedBotId = refValue !== '' ? refValue : legacyValue

    if (recordedBotId !== '') {
      const state = readBotState(this.statePath())
      const bot = state?.bots[recordedBotId]
      const current = currentSessionOf(bot)
      if (bot !== undefined && typeof bot === 'object' && current !== '') {
        return {
          sessionId: current,
          botId: recordedBotId,
          botName: botNameOf(bot, recordedBotId),
          botKnown: true,
          authoritative: true,
          source: 'bot-id',
        }
      }
      // Bot 已不存在、或此刻没有会话：botKnown 由派单期记下的身份决定，不由本次读盘成败决定。
      return { sessionId: ledgerId, botId: recordedBotId, botKnown: true, authoritative: false, source: 'bot-id' }
    }
    if (ledgerId === '') return { sessionId: '', botKnown: false, authoritative: false, source: 'legacy' }
    const bySession = resolveBotOfSession(ledgerId, this.opts)
    if (bySession === undefined) return { sessionId: ledgerId, botKnown: false, authoritative: false, source: 'legacy' }
    return {
      sessionId: bySession.sessionId,
      botId: bySession.botId,
      botName: bySession.botName,
      botKnown: true,
      authoritative: true,
      source: bySession.matchedBy === 'current' ? 'current-session' : 'segments',
    }
  }
}

export function createIdentity(opts: BotStateOpts = {}): IdentityResolver {
  return new IdentityResolver(opts)
}

// 让 `DispatchRecord` 在本类型的可赋值性上保持显式（核心以 DispatchRecord 调用 resolveReceiptTarget）。
export type IdentityDispatchRecord = DispatchRecord
