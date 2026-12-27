// 可选的 DSBot 身份子模块：只读 Bot 状态文件，供 Bot 名/别名解析与回执目标解析使用。
// 默认读 `$DSH_HOME/bot/state.json`（DSH_BOT_STATE_PATH 可覆盖）；读不出 / 坏 JSON / bots 形状不对
// 一律返回 undefined，绝不抛。只读，不写状态。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type BotStateEntry = {
  id?: unknown
  name?: unknown
  role?: unknown
  aliases?: unknown
  sessionId?: unknown
  segments?: unknown
}

export type BotState = { bots: Record<string, BotStateEntry> }

export type BotStateOpts = {
  botStatePath?: string
  env?: Record<string, string | undefined>
  home?: string
}

/** `DSH_BOT_STATE_PATH` 显式覆盖优先；否则 `$DSH_HOME/bot/state.json`（DSH_HOME 缺省 ~/.dsh）。 */
export function defaultBotStatePath(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const explicit = (env.DSH_BOT_STATE_PATH ?? '').trim()
  if (explicit !== '') return explicit
  const root = (env.DSH_HOME ?? '').trim() || join(home, '.dsh')
  return join(root, 'bot', 'state.json')
}

/** 同步读：身份服务四方法是同步契约，核心在建单/回执路径里直接取用。读不出返回 undefined。 */
export function readBotState(path: string): BotState | undefined {
  try {
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw) as { bots?: unknown }
    const bots = parsed?.bots
    if (typeof bots !== 'object' || bots === null || Array.isArray(bots)) return undefined
    return { bots: bots as Record<string, BotStateEntry> }
  } catch {
    return undefined
  }
}

export function currentSessionOf(bot: BotStateEntry | undefined): string {
  const sessionId = bot?.sessionId
  return typeof sessionId === 'string' ? sessionId : ''
}

export function botNameOf(bot: BotStateEntry | undefined, fallbackId: string): string {
  const name = bot?.name
  return typeof name === 'string' && name !== '' ? name : fallbackId
}

function loadBotState(opts: BotStateOpts): BotState | undefined {
  return readBotState(opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home))
}

/** 此刻所有 Bot 的主会话 id（`bots[*].sessionId`）。state 读不出返回空集（fail-open）。 */
export function mainBotSessionIds(opts: BotStateOpts = {}): Set<string> {
  const ids = new Set<string>()
  const state = loadBotState(opts)
  if (state === undefined) return ids
  for (const bot of Object.values(state.bots)) {
    const sessionId = currentSessionOf(bot)
    if (sessionId !== '') ids.add(sessionId)
  }
  return ids
}

/** 这个会话 id 是不是某个 Bot 此刻的主会话。判不出、读不到都按否（fail-open）。 */
export function isMainBotSession(sessionId: string, opts: BotStateOpts = {}): boolean {
  const wanted = (sessionId ?? '').trim()
  if (wanted === '') return false
  return mainBotSessionIds(opts).has(wanted)
}

export type BotOfSession = {
  botId: string
  botName: string
  sessionId: string
  matchedBy: 'current' | 'segments'
}

/**
 * 按会话 id 反查 Bot：当前 sessionId 优先；其次 segments[] 且只有一个 Bot 命中才认。
 * 反查不到、state 读不出来、多个 Bot 同时命中 —— 都返回 undefined（不猜）。
 */
export function resolveBotOfSession(sessionId: string, opts: BotStateOpts = {}): BotOfSession | undefined {
  const wanted = (sessionId ?? '').trim()
  if (wanted === '') return undefined
  const state = loadBotState(opts)
  if (state === undefined) return undefined
  const bots = Object.entries(state.bots).filter(([, bot]) => typeof bot === 'object' && bot !== null)
  for (const [botId, bot] of bots) {
    if (currentSessionOf(bot) === wanted) {
      return { botId, botName: botNameOf(bot, botId), sessionId: wanted, matchedBy: 'current' }
    }
  }
  const segmentHits: [string, BotStateEntry][] = []
  for (const [botId, bot] of bots) {
    const segments = Array.isArray(bot.segments) ? bot.segments : []
    const hit = segments.some(
      segment => typeof segment === 'object' && segment !== null && (segment as { sessionId?: unknown }).sessionId === wanted,
    )
    if (hit) segmentHits.push([botId, bot])
  }
  if (segmentHits.length !== 1) return undefined
  const [botId, bot] = segmentHits[0]
  const current = currentSessionOf(bot)
  if (current === '') return undefined
  return { botId, botName: botNameOf(bot, botId), sessionId: current, matchedBy: 'segments' }
}
