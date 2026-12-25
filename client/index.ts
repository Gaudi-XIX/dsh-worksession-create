// 客户端半边入口。宿主客户端模块系统按 exports["./client"] 加载 dist/client.js，
// 由 window.__ModuleLoader__ 交给 factory；本文件导出 name / inject / apply 三键。
//
// 槽位注册全程 try/catch：宿主没有 slots 服务、没有该槽位、注册抛错，都只跳过这一条，
// 另一条与插件其余部分照常（design 问 6 的降级面）。
import { renderSeat } from './config-form'

export const name = 'dsh-worksession-create'

export const inject = ['slots']

const LOCALE = 'dsh-worksession-create'

const BUNDLE_SLOT = 'plugins.bundle.config'
const ROW_SLOT = 'plugins.row.config'

/** 包详情页的槽位 key 是裸包名；插件列表行的 key 是 `<包名>#<row id>`。 */
const BUNDLE_KEY = 'dsh-worksession-create'
/** 行 id 是 cordis.patch.yml 里 insert 的 id（worksession-create），不是包名。 */
const ROW_KEY = 'dsh-worksession-create#worksession-create'
/** 独立可开关的 DSBot 身份行；给这一行单独登记详情，标题就可点开。 */
const DSBOT_ROW_KEY = 'dsh-worksession-create#dsbot-identity'

type ReactLike = { createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown }

/** DSBot 身份行的详情页：说明挂载条件与关闭后的退化路径，不显示通用启动参数表单。 */
function renderDsbotSeat(seat?: { view?: string } | null): unknown {
  if (seat !== null && seat !== undefined && seat.view === 'summary') return null
  const React = require('react') as ReactLike
  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 0' } },
    React.createElement('p', null, '仅在 DSBot 在场时挂载 worksession-identity 服务：解析 Bot 名/别名与派单回执目标。'),
    React.createElement('p', null, '没有读到 Bot 状态文件，或关掉本组件时，整块不挂载；核心只认显式 session id，不报错。'),
    React.createElement('p', null, '通用防呆与四个会话工具属于核心行，不受本开关影响。'),
  )
}

type SlotsLike = {
  inject?: (slotName: string, register: () => unknown) => unknown
  register?: (definition: { name: string; key: string; locale: string }, component: unknown) => unknown
}

function warn(message: unknown, error: unknown): void {
  try {
    console.warn('[dsh-worksession-create] ' + message, error)
  } catch {
    /* 宿主 console 不可用时静默 */
  }
}

function registerSlot(
  ctx: { slots?: SlotsLike } | null | undefined,
  slotName: string,
  key: string,
  component: unknown,
): void {
  try {
    const slots = ctx?.slots
    if (slots === null || slots === undefined) return
    if (typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
    slots.inject(slotName, () => slots.register?.({ name: slotName, key, locale: LOCALE }, component))
  } catch (error) {
    // 宿主不认识这个槽位时，注册抛错不能带走另一条注册。
    warn('槽位注册跳过 ' + slotName, error)
  }
}

function registerAll(ctx: { slots?: SlotsLike } | null | undefined): void {
  registerSlot(ctx, BUNDLE_SLOT, BUNDLE_KEY, renderSeat)
  registerSlot(ctx, ROW_SLOT, ROW_KEY, renderSeat)
  registerSlot(ctx, ROW_SLOT, DSBOT_ROW_KEY, renderDsbotSeat)
}

export function apply(ctx: ClientContext | null | undefined): void {
  if (ctx === null || ctx === undefined) return
  try {
    if (typeof ctx.inject !== 'function') return
    ctx.inject(['slots'], (scoped?: { slots?: SlotsLike } | null) => {
      try {
        registerAll(scoped ?? ctx)
      } catch (error) {
        warn('配置表单注册失败', error)
      }
    })
  } catch (error) {
    warn('槽位依赖不可用，配置表单不注册', error)
  }
}

type ClientContext = {
  inject?: (names: string[], callback: (scoped?: { slots?: SlotsLike } | null) => void) => unknown
  slots?: SlotsLike
}
