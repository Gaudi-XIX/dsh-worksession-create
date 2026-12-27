// 可选的 DSBot 身份子模块：检测到本机存在 DSBot 状态文件时，以 cordis Service 挂载
// `worksession-identity`（Bot 名/别名 → 会话、回执目标四层降级）。没有 DSBot 的通用
// DSH 环境不挂载、不报错，核心走只认显式 session id 的通用路径。
import { Service } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { defaultBotStatePath, readBotState } from '../bot-state'
import {
  type DispatchRecord,
  type HostCtx,
  type ReceiptTarget,
  type WorksessionIdentity,
} from '../core'
import { createIdentity } from './identity'

/** 与核心的 WORKSESSION_IDENTITY_SERVICE 逐字一致；本文件独立构建，不能运行时 import 核心。 */
export const WORKSESSION_IDENTITY_SERVICE = 'worksession-identity'

export class WorksessionIdentityService extends Service implements WorksessionIdentity {
  private readonly impl = createIdentity()

  constructor(ctx: unknown) {
    super(ctx as never, WORKSESSION_IDENTITY_SERVICE)
  }

  resolveReturnTarget(ref: string): { sessionId: string; botId?: string; botName?: string } | undefined {
    return this.impl.resolveReturnTarget(ref)
  }

  resolveDispatchingBot(sessionId: string): { botId: string; botName: string } | undefined {
    return this.impl.resolveDispatchingBot(sessionId)
  }

  resolveReceiptTarget(record: DispatchRecord): ReceiptTarget {
    return this.impl.resolveReceiptTarget(record)
  }

  /** 单轮超时提醒守门：只认 Bot 此刻的主会话（bots[*].sessionId），不认旧 segments。 */
  isCurrentBotSession(sessionId: string): boolean {
    return this.impl.isCurrentBotSession(sessionId)
  }
}

/** DSBot 是否在场：只看 Bot 状态文件能否读出 bots 表。纯读、不抛。 */
export function dsbotIdentityAvailable(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): boolean {
  return readBotState(defaultBotStatePath(env, home)) !== undefined
}

/** 有 DSBot 状态才挂身份服务；挂载失败不阻塞核心加载。 */
export function installDsbotIdentity(ctx: HostCtx): boolean {
  try {
    if (!dsbotIdentityAvailable()) return false
    const host = ctx as unknown as { plugin?: (plugin: unknown) => unknown }
    if (typeof host.plugin !== 'function') return false
    host.plugin(WorksessionIdentityService)
    return true
  } catch {
    return false
  }
}
