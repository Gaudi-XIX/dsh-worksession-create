// 完成回执（2026-10-28）：派出去的会话安静下来后，主动把一条短回执投回派活人的会话。
// 这里直接测 src/core.ts 的 createDispatchNotifier（注入假定时器，把 120 秒窗口变成确定的一步），
// 末尾一段测构建产物 index.js 的接线——那一段跑前要先 `bun run build`（与 plugin.test.ts 同口径）。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)
import {
  CONCLUSION_LINE_CLIP,
  MAX_RECEIPT_BODY_CHARS,
  RECEIPT_DETAILS_MARKER,
  MESSAGE_CLIP,
  QUIET_WINDOW_MS,
  appendDispatch,
  conclusionLine,
  createDispatchNotifier,
  installDispatchNotify,
  readLedger,
  receiptText,
  suggestDeadlineSeconds,
  type DispatchRecord,
  type HostCtx,
} from '../src/core'
import { RECEIPT_BACKOFF_MS, RECEIPT_MAX_ATTEMPTS, enqueueDeadline, enqueueEntry, readOutbox, receiptIdOf, writeOutbox } from '../src/outbox'
import { apply as applyBuilt } from '../index.js'

const TMP_ROOT = uniqueTmpRoot('notify')
const previousAutoResume = process.env.DSH_AUTORESUME_DISABLE

type Timer = { ms: number; fn: () => void | Promise<void>; cancelled: boolean }

type Scenario = {
  /** 目标会话在宿主那里报的状态（缺省 'idle'）。 */
  status?: unknown
  /** 按会话 id 单独指定状态；给了就以它为准（用来造「子会话还在跑」的场面）。 */
  statuses?: Record<string, unknown>
  /** 这些会话在宿主那里已经解析不出来（被销毁）。 */
  gone?: string[]
  /** 这些会话在宿主那里解析为 undefined（会话文件已经不在了）。 */
  resolveUndefined?: string[]
  /** 派活方会话已被销毁（resolveAgent 返回 error）。 */
  dispatcherGone?: boolean
  /** 宿主拒收这条提示词。 */
  promptThrows?: boolean
  /**
   * 读到的**末条** assistant 文本。缺省是一条无标记的普通正文，
   * `null` = 一条带文本的 assistant 消息都没有。
   */
  lastText?: string | null
  /** 宿主没有 sessionController.events（老宿主 / 假载体）。 */
  pageMissing?: boolean
  /** page 抛错（宿主拒答）。 */
  pageThrows?: boolean
  /** page 返回空 records。 */
  emptyPage?: boolean
  /** page 返回的 8 条事件里没有 assistant 文本（更早那条 assistant 文本落在窗口之外）。 */
  windowWithoutAssistant?: boolean
  /** resolveAgent 回的 session.seq（缺省 1；给 undefined 造「拿不到 seq」）。 */
  seq?: unknown
  /** 前 N 次 prompt 被宿主丢掉（造「这一轮投不出去、账上留债」的场面）。 */
  promptFails?: number
  /**
   * 原生子代理树：键是根会话 id，值是 `subagents.listDescendants` 返回的扁平行（含 depth 嵌套行），
   * `'throws'` = 读取失败。缺省不提供 `subagents` 服务（旧宿主，沿用原完成回执行为）。
   */
  subagentsTree?: Record<string, unknown[] | 'throws'>
  /** 活 Agent 注册表里各会话的 status（缺省 undefined = 该 agent 不在了，不算 running）。 */
  agentStatuses?: Record<string, unknown>
  /** 不提供宿主 `agents` 注册表（有子代理树也判不了活跃）。 */
  agentsMissing?: boolean
}

function ledgerFor(name: string): string {
  return join(TMP_ROOT, `notify-${name}.jsonl`)
}

/** 回执落盘账的落点：与台账同目录（真实环境里跟 DSH_WORKSESSION_CREATE_LEDGER 走，见 design D12）。 */
function outboxFor(name: string): string {
  return join(TMP_ROOT, `notify-${name}.outbox.json`)
}

/** 一条台账记录：默认是本插件派出去、且记着派活人的形态。 */
async function seed(ledgerPath: string, overrides: Partial<DispatchRecord> = {}): Promise<DispatchRecord> {
  const record: DispatchRecord = {
    sessionId: 'sess-1',
    title: '投标跟进',
    placement: 'workspace ws-1 (投标)',
    dispatchedAt: 1_000_000,
    promptHead: '接着做投标第三章',
    dispatcherSessionId: 'chief-1',
    ...overrides,
  }
  await appendDispatch(ledgerPath, record)
  return record
}

function harness(name: string, scenario: Scenario = {}) {
  const ledgerPath = ledgerFor(name)
  const timers: Timer[] = []
  const prompts: Record<string, unknown>[] = []
  const resolvedIds: string[] = []
  const logs: string[] = []
  let clock = 2_000_000

  // 读回通道：形状照真实存储（assistant/message 的文本在 data.message.content 的 text 块里，
  // 与 fixtures/events.ts 同口径）；默认给一条无标记的普通正文。
  const page = async () => {
    if (scenario.pageThrows === true) throw new Error('the harness would not page this Session')
    if (scenario.emptyPage === true) return { records: [], hasMore: false }
    if (scenario.windowWithoutAssistant === true) {
      // 窗口只装得下 8 条事件，这里整窗都是非 assistant 事件；更早那条带文本的 assistant 落在窗口之外。
      return {
        records: Array.from({ length: 8 }, (_, index) => ({
          event: { type: 'tool/call', seq: 11 + index, time: 1, data: { turn: 1, step: 1, name: 'read' } },
        })),
        hasMore: false,
      }
    }
    const text = scenario.lastText === undefined ? '改完了，结论是 A。' : scenario.lastText
    if (text === null) {
      return { records: [{ event: { type: 'turn/end', seq: 12, data: { turn: 1, reason: { kind: 'completed' } } } }], hasMore: false }
    }
    return {
      records: [
        {
          event: {
            type: 'assistant/message',
            seq: 10,
            time: 1,
            data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '先想一下' }, { type: 'text', text }] } },
          },
        },
        { event: { type: 'turn/end', seq: 12, time: 1, data: { turn: 1, reason: { kind: 'completed' } } } },
      ],
      hasMore: false,
    }
  }

  const controller = {
    async resolveAgent(sessionId: string) {
      resolvedIds.push(sessionId)
      if (sessionId === 'chief-1' && scenario.dispatcherGone === true) return { error: { message: 'no such Session' } }
      if (scenario.gone?.includes(sessionId) === true) return { error: { message: 'no such Session' } }
      if (scenario.resolveUndefined?.includes(sessionId) === true) return undefined
      const status =
        sessionId === 'chief-1'
          ? 'running'
          : scenario.statuses !== undefined && sessionId in scenario.statuses
            ? scenario.statuses[sessionId]
            : 'status' in scenario
              ? scenario.status
              : 'idle'
      return { agent: { session: { id: sessionId, seq: 'seq' in scenario ? scenario.seq : 1 }, status } }
    },
    async prompt(options: Record<string, unknown>) {
      if (scenario.promptThrows === true) throw new Error('the host refused the prompt')
      if (typeof scenario.promptFails === 'number' && scenario.promptFails > 0) {
        scenario.promptFails -= 1
        throw new Error('the host dropped the prompt')
      }
      prompts.push(options)
      return true
    },
    ...(scenario.pageMissing === true ? {} : { events: page }),
  }

  // 原生子代理（2026-12-29）：照真实宿主形状——`subagents.listDescendants(rootId)` 给扁平行，
  // `agents.get(id)?.status` 判活跃；场景没给树时两个服务都不提供（旧宿主路径）。
  const subagentsService =
    scenario.subagentsTree === undefined
      ? undefined
      : {
          async listDescendants(rootSessionId: string) {
            const tree = scenario.subagentsTree?.[rootSessionId]
            if (tree === undefined) return []
            if (tree === 'throws') throw new Error('the harness would not list subagents')
            return tree
          },
        }
  const agentsService =
    scenario.agentsMissing === true
      ? undefined
      : {
          get(sessionId: string) {
            const status = scenario.agentStatuses?.[sessionId]
            return status === undefined ? undefined : { status }
          },
        }

  const outboxPath = outboxFor(name)
  const notifier = createDispatchNotifier({
    ledger: ledgerPath,
    outboxPath,
    controllerOf: () => controller as unknown as HostCtx['sessionController'],
    subagentsOf: () => subagentsService as unknown as HostCtx['subagents'],
    agentsOf: () => agentsService as unknown as HostCtx['agents'],
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer: Timer = { ms, fn, cancelled: false }
      timers.push(timer)
      return timer
    },
    clearTimer: handle => {
      ;(handle as Timer).cancelled = true
    },
    log: line => {
      logs.push(line)
    },
  })

  return {
    ledgerPath,
    outboxPath,
    notifier,
    timers,
    prompts,
    resolvedIds,
    logs,
    controller,
    /** 时间往前走（真实场景里下一轮的 endTime 必然晚于上次投递时刻）。 */
    tick: (ms: number) => {
      clock += ms
    },
    clock: () => clock,
  }
}

async function fire(timer: Timer | undefined): Promise<void> {
  if (timer === undefined) throw new Error('no timer was set')
  if (timer.cancelled) throw new Error('this timer was cancelled')
  await timer.fn()
}

/** 取一条 prompt 的正文：本插件每次只发一个 text 块。 */
function textOf(prompt: Record<string, unknown> | undefined): string {
  if (prompt === undefined) throw new Error('no prompt was sent')
  return (prompt.content as { type: string; text: string }[])[0].text
}

/**
 * 记账（capture）在 turn/end 里是 fire-and-forget——宿主事件面没人 await 它。
 * 断言盘上的账之前，等它真的落地（轮询到条件成立，最多 1 秒）。
 */
async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function endTurn(notifier: ReturnType<typeof harness>['notifier'], turn: number, kind = 'completed'): Promise<void> {
  await notifier.onEvent({ id: 'sess-1' }, { type: 'turn/end', data: { turn, reason: { kind } } })
}

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
  // 末尾「构建产物」那一段会显式传 workspace；给一份开启可变工作区的环境配置。
  await writeFile(join(TMP_ROOT, 'launch-options.json'), JSON.stringify({
    model: '', effort: '', permission: 'danger-full-access', preset: 'auto',
    team_mode: false, workspace: '', folder: '', workDir: '', allowVariableWorkspace: true,
  }), 'utf8')
  // 末尾「构建产物」那一段会调 apply()；启动自检默认延迟 6 秒读真盘并投真会话，这里整段关掉。
  process.env.DSH_AUTORESUME_DISABLE = '1'
})

afterAll(async () => {
  if (previousAutoResume === undefined) delete process.env.DSH_AUTORESUME_DISABLE
  else process.env.DSH_AUTORESUME_DISABLE = previousAutoResume
  // 自测自清：只删本文件这次运行取的临时根。
  await rm(TMP_ROOT, { force: true, recursive: true })
})

describe('完成回执：投递通道与正文', () => {
  test('安静到点后，用 controller.prompt(queue) 把回执投给派活方：首行认单，第二段带最终答复原文', async () => {
    const h = harness('delivers')
    await seed(h.ledgerPath)
    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 1 } })
    await endTurn(h.notifier, 1)

    // 到点之前什么都不发：先等满一个静默窗口。
    expect(h.prompts).toHaveLength(0)
    expect(h.notifier.pending().map(entry => entry.sessionId)).toEqual(['sess-1'])
    expect(h.timers).toHaveLength(1)
    expect(h.timers[0].ms).toBe(QUIET_WINDOW_MS)

    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])

    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    expect(h.prompts[0].mode).toBe('queue')
    expect(typeof h.prompts[0].requestId).toBe('string')
    const text = (h.prompts[0].content as { type: string; text: string }[])[0].text
    const lines = text.split('\n')
    // 首行是「哪一单」：标题 + sessionId + 结束时刻 + 轮次/原因；0.20.0 起首行不带模型写的状态标记。
    expect(lines[0].startsWith('[Dispatch receipt · 投标跟进] · session sess-1 · ended ')).toBe(true)
    expect(lines[0]).toContain('turn 1')
    expect(lines[0]).toContain('reason: completed')
    expect(lines[0]).not.toContain('[DISPATCH DONE]')
    // 第二段直接带最终答复原文（去掉首尾空白，最多 12000 字符；超出截断并给读回指针）。
    expect(text).toContain('改完了，结论是 A。')
    expect(text.split('\n').slice(1).join('\n')).toBe('改完了，结论是 A。')
    expect(text).not.toContain('先想一下')
    expect(text).not.toMatch(/取全文|看全文|full[\s-]*text/i)
    // 复核顺序：先向宿主核目标会话是否真的空闲，再核派活方还在不在。
    // 2026-11-21 起多一次 sess-1：turn/end 记账（capture）要先取目标会话的 seq 才能算出 receiptId，
    // 所以目标会话被解析两次（记账一次、投递一次），顺序仍是「目标 → 派活方」。
    expect(h.resolvedIds).toEqual(['sess-1', 'sess-1', 'chief-1'])
    // 静默期结束、台账留痕。
    expect(h.notifier.pending()).toEqual([])
    expect(typeof (await readLedger(h.ledgerPath))[0].notifiedAt).toBe('number')
  })

  test('回执正文：首行无模型状态标记；第二段是最终答复原文；正文缺省时是带会话 id 的机械说明', () => {
    const text = receiptText({ title: '投标跟进' }, 'sess-9', 1_769_000_000_000, '', 3, 'completed', '结论正文')
    expect(text.startsWith('[Dispatch receipt · 投标跟进] · session sess-9 · ended ')).toBe(true)
    expect(text.split('\n')[0]).not.toContain('[DISPATCH DONE]')
    expect(text.split('\n')[0]).not.toContain('[NEEDS USER]')
    expect(text).toContain('turn 3')
    expect(text).toContain('reason: completed')
    expect(text).toContain('2026-')
    // 正文缺省（或只有空白）时发一条带会话 id 的机械说明，不静默扣住。
    const blank = receiptText({ title: '投标跟进' }, 'sess-9', 0, '', 1, 'completed', '   ')
    expect(blank.split('\n')).toHaveLength(2)
    expect(blank.split('\n')[1]).toContain('ended normally')
    expect(blank.split('\n')[1]).toContain('could not be read or was empty')
    expect(blank.split('\n')[1]).toContain('sess-9')
    // 标题与轮次缺失时也要能写出话，不许出现 undefined。
    const bare = receiptText({}, 'sess-9', 0)
    expect(bare.startsWith('[Dispatch receipt · (untitled)] · session sess-9')).toBe(true)
    expect(bare).toContain('turn ?')
    expect(bare).not.toContain('undefined')
    // 正文整体进回执（去掉首尾空白），不做首行提取，也不提前截断；正文里旧标记原样保留。
    const withBody = receiptText(
      { title: '投标跟进' },
      'sess-9',
      0,
      '',
      1,
      'completed',
      '# 结论：全绿\n- 明细见报告\n[DISPATCH DONE]',
    )
    expect(withBody).toContain('# 结论：全绿\n- 明细见报告\n[DISPATCH DONE]')
  })

  test('超长正文：只保留前 12000 字符，截断提示说明总长，并只承诺读回原文与单条 2000 字符上限', () => {
    const long = `${'情况说明。'.repeat(3000)}\n[DISPATCH DONE]`
    expect(long.length).toBeGreaterThan(MAX_RECEIPT_BODY_CHARS)
    expect(MAX_RECEIPT_BODY_CHARS).toBe(12000)
    const text = receiptText({ title: '投标跟进' }, 'sess-9', 1_769_000_000_000, '', 2, 'completed', long)
    const parts = text.split('\n')
    expect(parts[0]).toContain('[Dispatch receipt · 投标跟进] · session sess-9')
    expect(parts[0]).not.toContain('[DISPATCH DONE]')
    // 行为与上限不变：正文只取前 12000 字符，第 12001 个字符不进回执；首行不参与截断。
    expect(text).toContain(long.slice(0, MAX_RECEIPT_BODY_CHARS))
    expect(text).not.toContain(long.slice(0, MAX_RECEIPT_BODY_CHARS + 1))
    expect(MESSAGE_CLIP).toBe(2000)
    expect(text).toContain(`...(truncated, ${long.length} chars total; call read_session_transcript to read back this Session's messages: each message shows at most its first ${MESSAGE_CLIP} characters and its total length)`)
    expect(text).toMatch(/read back this Session's messages/)
    // 不许再承诺取回超长消息的完整内容：不出现取全文 / full text / 全文。
    expect(text).not.toMatch(/取全文|看全文|full[\s-]*text|全文/i)
    expect(text).not.toContain('conclusion cut')
  })

  test('conclusionLine（正常收尾短结论指针）：末尾只承诺读回原文，明说单条最多显示前 2000 字符并标出总长度', () => {
    const text = conclusionLine('# 结论：全绿\n- 明细见报告\n[DISPATCH DONE]', 'sess-9')
    expect(text).toBe(`结论：全绿 · session sess-9 · read_session_transcript 读回原文（单条最多显示前 ${MESSAGE_CLIP} 字符并标出总长度）`)
    expect(text).toContain('单条最多显示前 2000 字符并标出总长度')
    expect(text).not.toMatch(/取全文|看全文|full[\s-]*text|全文/i)
    // 取不到结论行时给出机械占位，不要求模型写标记。
    const blank = conclusionLine('   ', 'sess-9')
    expect(blank).toBe(`(no final reply) · session sess-9 · read_session_transcript 读回原文（单条最多显示前 ${MESSAGE_CLIP} 字符并标出总长度）`)
    expect(blank).not.toMatch(/取全文|看全文|full[\s-]*text|全文/i)
  })

  test('完成回执正文切片：标志前为空/无标志回退全文；超 12000 截断提示不变', () => {
    const marker = RECEIPT_DETAILS_MARKER
    expect(marker).toBe('[DISPATCH DETAILS]')
    // 有标志：只取标志之前的文本（含结论与下一步），标志与其后内容不进回执。
    const withMarker = receiptText({ title: '投标跟进' }, 'sess-9', 0, '', 1, 'completed',
      '结论：全绿，3/3 通过。\n下一步：跑回归。\n[DISPATCH DETAILS]\n过程：改了 3 个文件。\n测试日志很长很长')
    expect(withMarker).toContain('结论：全绿，3/3 通过。\n下一步：跑回归。')
    expect(withMarker).not.toContain('过程：改了 3 个文件')
    expect(withMarker.split('\n').slice(1).join('\n')).toBe('结论：全绿，3/3 通过。\n下一步：跑回归。')
    // 标志前为空（首行就是标志）→ 回退整段原文。
    const markerFirst = receiptText({ title: '投标跟进' }, 'sess-9', 0, '', 1, 'completed',
      `${marker}\n结论其实在这里`)
    expect(markerFirst).toContain('结论其实在这里')
    expect(markerFirst.split('\n').slice(1).join('\n')).toBe(`${marker}\n结论其实在这里`)
    // 无标志 → 回退整段原文（与 0.20.0 行为一致），旧标记原样保留。
    const noMarker = receiptText({ title: '投标跟进' }, 'sess-9', 0, '', 1, 'completed',
      '只有一段结论，没有标志。\n[DISPATCH DONE] 也原样保留')
    expect(noMarker.split('\n').slice(1).join('\n')).toBe('只有一段结论，没有标志。\n[DISPATCH DONE] 也原样保留')
    // 切片后仍受 12000 上限约束：标志前超长 → 照旧截断并带读回提示，标志与其后不进回执。
    const prefix = '前缀说明。'.repeat(7000)
    const long = `${prefix}\n${marker}\n过程明细`
    expect(long.length).toBeGreaterThan(MAX_RECEIPT_BODY_CHARS)
    const truncated = receiptText({ title: '投标跟进' }, 'sess-9', 0, '', 1, 'completed', long)
    expect(truncated).toContain(prefix.slice(0, MAX_RECEIPT_BODY_CHARS))
    expect(truncated).not.toContain(prefix.slice(0, MAX_RECEIPT_BODY_CHARS + 1))
    // 截断提示的总长按切片后的正文算（标志前文本，去尾部空白）：35000 字符。
    expect(truncated).toContain(`...(truncated, ${prefix.length} chars total; call read_session_transcript to read back`)
    expect(truncated).not.toContain(marker)
    // 标志前为空但标志后超长 → 回退整段照旧截断（信息不丢，读回可取）。
    const longAfter = `${marker}\n${'过程。'.repeat(7000)}`
    const t2 = receiptText({ title: '投标跟进' }, 'sess-9', 0, '', 1, 'completed', longAfter)
    expect(t2).toContain(longAfter.slice(0, MAX_RECEIPT_BODY_CHARS))
    expect(t2).toContain(`...(truncated, ${longAfter.length} chars total`)
  })

  test('异常结局回执不受标志影响：正文里的标志不做切片（分支不变）', () => {
    const text = receiptText({ title: '投标跟进' }, 'sess-9', 0, '[DISPATCH ENDED: error]', 1, 'error',
      '[DISPATCH DETAILS]\n半成品输出一行', 'error')
    expect(text.split('\n')[0]).toContain('[DISPATCH ENDED: error]')
    // firstContentLine 语义不变：取第一个有内容的行（去掉行首标记符号），这里恰是标志本身。
    expect(text).toContain('last output (may be partial): [DISPATCH DETAILS]')
    expect(text).not.toContain('This dispatch ended normally')
  })

  test('异常结局两种 nextSteps（blocked 与非 blocked）：都只说读回原文与单条 2000 字符上限，不承诺取全文/full text', () => {
    const blocked = receiptText({ title: '投标跟进' }, 'sess-9', 0, '[DISPATCH ENDED: blocked]', 1, 'blocked', undefined, 'blocked')
    const aborted = receiptText({ title: '投标跟进' }, 'sess-9', 0, '[DISPATCH ENDED: aborted]', 1, 'aborted', undefined, 'aborted')
    const pointer = `可用 read_session_transcript 读回该会话的原文（单条最多显示前 ${MESSAGE_CLIP} 字符并标出总长度）。`
    expect(blocked).toContain('这条会话停在等审批或答问')
    expect(blocked).toContain(pointer)
    expect(aborted).toContain('结局已终：这条会话不会自己继续')
    expect(aborted).toContain(pointer)
    for (const text of [blocked, aborted]) {
      expect(text).not.toMatch(/取全文|看全文|full[\s-]*text|全文/i)
    }
  })
})

describe('完成回执：门一（假回执）与门二（复核空闲）', () => {
  test('门一：turn/end 是关停或叫停（aborted）→ 不走完成回执的四门，当场投一条结局回执', async () => {
    const h = harness('aborted')
    await seed(h.ledgerPath)
    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 1 } })
    await endTurn(h.notifier, 1, 'aborted')
    // 结局回执当场投，不排 120 秒静默窗口，也不留在 pending 里。
    expect(h.timers).toHaveLength(0)
    expect(h.notifier.pending()).toEqual([])
    expect(h.prompts).toHaveLength(1)
    expect(textOf(h.prompts[0]).split('\n')[0]).toContain('[DISPATCH ENDED: aborted]')
  })

  test('门二：到点后宿主说它仍在跑（status=running）→ 不投', async () => {
    const h = harness('busy', { status: 'running' })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 2)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('does not report it idle'))).toBe(true)
  })

  test('门二：认不出的状态（undefined）也不投——只认 idle', async () => {
    const h = harness('unknown-status', { status: undefined })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 2)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('status=undefined'))).toBe(true)
  })
})

describe('结局回执：宿主直报的 reason 就是结论，不读正文、不判终态标记', () => {
  // 2026-11-03 全扫本机会话日志（当日 1,740 份文件、7,851 条 turn/end）实测到的 reason.kind 取值。
  for (const kind of ['aborted', 'interrupted', 'error', 'blocked', 'max-tokens', 'stop', 'whatever']) {
    test(`reason=${kind} → 当场投一条结局回执，首行 [DISPATCH ENDED: ${kind}]`, async () => {
      const h = harness(`reason-${kind}`)
      await seed(h.ledgerPath)
      await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 1 } })
      await endTurn(h.notifier, 1, kind)
      expect(h.timers).toHaveLength(0)
      expect(h.notifier.pending()).toEqual([])
      expect(h.prompts).toHaveLength(1)
      const text = textOf(h.prompts[0])
      const lines = text.split('\n')
      expect(lines[0]).toContain(`[DISPATCH ENDED: ${kind}]`)
      // 结局标签与终态标记不许混：派活人不能把异常收尾读成「停在等人」。
      expect(lines[0]).not.toContain('[DISPATCH BLOCKED]')
      expect(lines[0]).not.toContain('[DISPATCH DONE]')
      expect(lines[0]).toContain(`reason: ${kind}`)
      expect(text).toContain('This dispatch did not finish:')
      expect(text).not.toContain('No terminal mark was written for it')
      // 两类 nextSteps 都只承诺读回原文并明说单条 2000 字符上限，不承诺拿回超长消息的完整内容。
      expect(text).toContain(`read_session_transcript 读回该会话的原文（单条最多显示前 ${MESSAGE_CLIP} 字符并标出总长度）。`)
      expect(text).toContain(kind === 'blocked' ? '这条会话停在等审批或答问' : '结局已终：这条会话不会自己继续')
      expect(text).not.toMatch(/取全文|看全文|full[\s-]*text|全文/i)
    })
  }

  test('reason 缺失（拿不到收尾原因）→ 记 unknown，照样投一条', async () => {
    const h = harness('reason-absent')
    await seed(h.ledgerPath)
    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/end', data: { turn: 1 } })
    expect(h.timers).toHaveLength(0)
    expect(h.prompts).toHaveLength(1)
    const text = textOf(h.prompts[0])
    expect(text.split('\n')[0]).toContain('[DISPATCH ENDED: unknown]')
    expect(text).toContain('the host reported no reason at all')
  })

  test('blocked 单独一句：可能只是停在等审批，别急着重派', async () => {
    const h = harness('reason-blocked-next')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'blocked')
    const text = textOf(h.prompts[0])
    expect(text).toContain('the turn parked waiting on an approval or an answer')
    expect(text).toContain('这条会话停在等审批或答问')
    expect(text).toContain(`可用 read_session_transcript 读回该会话的原文（单条最多显示前 ${MESSAGE_CLIP} 字符并标出总长度）。`)
    expect(text).not.toMatch(/取全文|看全文|full[\s-]*text|全文/i)
  })

  test('正常收尾（completed）照旧进静默窗口', async () => {
    const h = harness('reason-completed')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'completed')
    expect(h.timers).toHaveLength(1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
  })
})

describe('完成回执：门三，自己派的活还没停就不算做完', () => {
  test('它派出去的工人还在跑 → 不投（分段派工，不是整单完成）', async () => {
    const h = harness('busy-child', { statuses: { 'sess-1': 'idle', 'sess-2': 'running' } })
    await seed(h.ledgerPath)
    await seed(h.ledgerPath, { sessionId: 'sess-2', title: '第三章', dispatcherSessionId: 'sess-1' })
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('waiting rather than finished'))).toBe(true)
    // 没投就不许记 notifiedAt：工人停下来、它再跑一轮后还要能投。
    expect((await readLedger(h.ledgerPath)).find(record => record.sessionId === 'sess-1')?.notifiedAt).toBeUndefined()
  })

  test('工人已经停了 → 照常投（这一单才算收口）', async () => {
    const h = harness('idle-child', { statuses: { 'sess-1': 'idle', 'sess-2': 'idle' } })
    await seed(h.ledgerPath)
    await seed(h.ledgerPath, { sessionId: 'sess-2', title: '第三章', dispatcherSessionId: 'sess-1' })
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
  })

  test('工人已被销毁（解析不出来）→ 按「已停」算，照常投', async () => {
    const h = harness('gone-child', { gone: ['sess-gone'] })
    await seed(h.ledgerPath)
    await seed(h.ledgerPath, { sessionId: 'sess-gone', title: '第三章', dispatcherSessionId: 'sess-1' })
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
  })

  test('别家派出去的会话不算它的子会话（只认 dispatcherSessionId 指向它的行）', async () => {
    const h = harness('unrelated-child', { statuses: { 'sess-1': 'idle', 'sess-3': 'running' } })
    await seed(h.ledgerPath)
    await seed(h.ledgerPath, { sessionId: 'sess-3', title: '别人的活', dispatcherSessionId: 'chief-9' })
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
  })
})

describe('完成回执：门三的原生子代理树（subagent 工具派出的子代理）', () => {
  test('原生子代理还在 running、台账没有子工作会话 → 静默到点不投，账仍 pending', async () => {
    const h = harness('native-busy', {
      subagentsTree: { 'sess-1': [{ kind: 'child', id: 'sa-1', depth: 1, mode: 'continuable' }] },
      agentStatuses: { 'sa-1': 'running' },
    })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'native-busy receipt captured')
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
    expect((await readLedger(h.ledgerPath))[0].notifiedAt).toBeUndefined()
    expect(h.logs.some(line => line.includes('native subagent (sa-1) is still running'))).toBe(true)
  })

  test('子代理全部停下来之后的下一次重试 → 正常投递', async () => {
    const scenario: Scenario = {
      subagentsTree: { 'sess-1': [{ kind: 'child', id: 'sa-1', depth: 1, mode: 'continuable' }] },
      agentStatuses: { 'sa-1': 'running' },
    }
    const h = harness('native-stopped', scenario)
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'native-stopped receipt captured')
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
    // 子代理停下来了：下一次退避重试才允许投。
    scenario.agentStatuses!['sa-1'] = 'idle'
    await fire(h.timers[h.timers.length - 1])
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    expect((await readOutbox(h.outboxPath))[0].status).toBe('delivered')
  })

  test('嵌套子孙（depth 2）还在 running → 也拦住', async () => {
    const h = harness('native-nested-busy', {
      subagentsTree: {
        'sess-1': [
          { kind: 'child', id: 'sa-outer', depth: 1, mode: 'continuable' },
          { kind: 'child', id: 'sa-inner', depth: 2, parentId: 'sa-outer', mode: 'continuable' },
        ],
      },
      agentStatuses: { 'sa-outer': 'idle', 'sa-inner': 'running' },
    })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'native-nested-busy receipt captured')
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
    expect(h.logs.some(line => line.includes('native subagent (sa-inner) is still running'))).toBe(true)
  })

  test('别的会话的子代理在跑 → 不误拦它', async () => {
    const h = harness('native-unrelated', {
      subagentsTree: { 'sess-other': [{ kind: 'child', id: 'sa-other', depth: 1, mode: 'continuable' }] },
      agentStatuses: { 'sa-other': 'running' },
    })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
  })

  test('台账门仍然生效：create_session 派出的子工作会话在跑，原生树为空也不投', async () => {
    const h = harness('native-ledger-still-gates', {
      statuses: { 'sess-1': 'idle', 'sess-2': 'running' },
      subagentsTree: { 'sess-1': [] },
    })
    await seed(h.ledgerPath)
    await seed(h.ledgerPath, { sessionId: 'sess-2', title: '第三章', dispatcherSessionId: 'sess-1' })
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('waiting rather than finished'))).toBe(true)
  })

  test('子代理树读不出来 → 保守保持 pending，不投假完成', async () => {
    for (const [name, scenario] of [
      ['native-tree-throws', { subagentsTree: { 'sess-1': 'throws' } }],
      ['native-no-agents', { subagentsTree: { 'sess-1': [{ kind: 'child', id: 'sa-1', depth: 1 }] }, agentsMissing: true }],
      ['native-diagnostic', { subagentsTree: { 'sess-1': [{ kind: 'diagnostic', id: 'sa-bad', depth: 1, reason: 'corrupt' }] } }],
    ] as const) {
      const h = harness(name, scenario as Scenario)
      await seed(h.ledgerPath)
      await endTurn(h.notifier, 1)
      await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, `${name} receipt captured`)
      await fire(h.timers[0])
      expect(h.prompts, name).toHaveLength(0)
      expect((await readOutbox(h.outboxPath))[0].status, name).toBe('pending')
      expect(
        h.logs.some(line => line.includes('no receipt was sent, because a running descendant would make this a false completion')),
        name,
      ).toBe(true)
    }
  })

  test('宿主有 subagents 服务但树是空的 → 照常投递（不误拦）', async () => {
    const h = harness('native-empty-tree', { subagentsTree: { 'sess-1': [] } })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
  })
})

describe('完成回执：0.20.0 无标记自动回交（原门四已删除）', () => {
  test('普通正文、无任何标记 → 静默后照投一次，正文原样送达、首行无模型状态标记', async () => {
    const h = harness('plain-finish', { lastText: '这一轮先到这，等第三章跑完再看。' })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 2)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    const text = textOf(h.prompts[0])
    expect(text.split('\n')[0]).not.toContain('[DISPATCH DONE]')
    expect(text.split('\n').slice(1).join('\n')).toBe('这一轮先到这，等第三章跑完再看。')
  })

  test('旧会话正文仍带 [DISPATCH DONE] → 原样送达，不作为动作依据，也不出现 no-mark 丢弃', async () => {
    const h = harness('legacy-mark', { lastText: '改完了。\n[DISPATCH DONE]' })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 2)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    const text = textOf(h.prompts[0])
    expect(text).toContain('改完了。\n[DISPATCH DONE]')
    expect(text.split('\n')[0]).not.toContain('[DISPATCH DONE]')
    expect(h.logs.some(line => line.includes('no terminal mark'))).toBe(false)
    expect(h.logs.some(line => line.includes('no-mark'))).toBe(false)
  })

  test('正文带 [DISPATCH DETAILS] → 回执只带标志之前，标志与其后留在转录里', async () => {
    const h = harness('details-marker', { lastText: '结论：全绿。\n下一步：跑回归。\n[DISPATCH DETAILS]\n过程明细' })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 2)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    const text = textOf(h.prompts[0])
    expect(text.split('\n').slice(1).join('\n')).toBe('结论：全绿。\n下一步：跑回归。')
    expect(text).not.toContain('过程明细')
    expect(text.split('\n')[0]).not.toContain('[DISPATCH DETAILS]')
  })

  test('标志在首行（前缀为空）→ 回执回退整段原文，不扣回执', async () => {
    const h = harness('marker-first-line', { lastText: '[DISPATCH DETAILS]\n结论其实在这里' })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 2)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    expect(textOf(h.prompts[0]).split('\n').slice(1).join('\n')).toBe('[DISPATCH DETAILS]\n结论其实在这里')
  })

  test('正文中间只引用旧标记 → 同样照投，插件不解析标记', async () => {
    const h = harness('quoted-legacy-mark', {
      lastText: '报告里写了一句「末行恰一个 [DISPATCH DONE]」，但这一条正文并没有以标记结尾。',
    })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 2)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    expect(textOf(h.prompts[0])).toContain('末行恰一个 [DISPATCH DONE]')
  })

  test('读不到或读空正文 → 仍投仅说明回执，不记 abandoned (unreadable)', async () => {
    for (const [name, scenario] of [
      ['no-page', { pageMissing: true }],
      ['page-throws', { pageThrows: true }],
      ['empty-page', { emptyPage: true }],
      ['no-assistant', { lastText: null }],
      ['window-no-assistant', { windowWithoutAssistant: true }],
      ['no-seq', { seq: undefined }],
    ] as const) {
      const h = harness(name, scenario)
      await seed(h.ledgerPath)
      await endTurn(h.notifier, 1)
      await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, `${name} receipt captured`)
      const captured = await readOutbox(h.outboxPath)
      expect(captured[0].status).toBe('pending')
      expect(captured[0].abandonedReason).toBeUndefined()
      await fire(h.timers[0])
      expect(h.prompts).toHaveLength(1)
      const text = textOf(h.prompts[0])
      expect(text).toContain('ended normally')
      expect(text).toContain('could not be read or was empty')
      expect(text).toContain('sess-1')
      const after = await readOutbox(h.outboxPath)
      expect(after[0].status).toBe('delivered')
    }
  })

  test('读不到正文时待投可重试，重试成功即结清，不会永远 pending', async () => {
    const h = harness('textless-retry', { pageMissing: true, promptFails: 1 })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the textless receipt to be captured')
    const captured = await readOutbox(h.outboxPath)
    expect(captured[0].status).toBe('pending')
    expect(captured[0].receiptId).toBe('sess-1@2000000')
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
    expect((await readOutbox(h.outboxPath))[0].abandonedReason).toBeUndefined()
    await fire(h.timers[1])
    expect(h.prompts).toHaveLength(1)
    expect(textOf(h.prompts[0])).toContain('ended normally')
    expect((await readOutbox(h.outboxPath))[0].status).toBe('delivered')
  })
})

describe('deadline 建议值：近 30 条有效样本派活时长的 p95 × 1.2', () => {
  function sample(index: number, minutes: number, overrides: Partial<DispatchRecord> = {}): DispatchRecord {
    const at = 1_000_000 + index * 1_000
    return {
      sessionId: `sess-sample-${index}`,
      title: '样本',
      placement: 'workspace ws-1',
      dispatchedAt: at,
      promptHead: 'p',
      notifiedAt: at + minutes * 60_000,
      ...overrides,
    }
  }

  test('5 个样本 [10,20,30,40,100] 分钟 → p95 88 → ×1.2 105.6 → 106 分钟 = 6360 秒', () => {
    const records = [10, 20, 30, 40, 100].map((minutes, index) => sample(index, minutes))
    expect(suggestDeadlineSeconds(records)).toBe(6360)
  })

  test('有效样本不足 5 条 → 不给数值（如实说样本不够）', () => {
    expect(suggestDeadlineSeconds([10, 20, 30, 40].map((minutes, index) => sample(index, minutes)))).toBeUndefined()
    expect(suggestDeadlineSeconds([])).toBeUndefined()
  })

  test('notifiedAt 缺失或 <= dispatchedAt 的记录被剔除', () => {
    const valid = [10, 20, 30, 40, 100].map((minutes, index) => sample(index, minutes))
    const junk = [
      sample(10, 50, { notifiedAt: undefined }),
      sample(11, 50, { notifiedAt: 1_011_000 }), // 与 dispatchedAt 相等（to <= from）
      sample(12, 50, { notifiedAt: 999 }), // 早于派活
    ]
    const mixed = [junk[0], valid[0], valid[1], junk[1], valid[2], valid[3], junk[2], valid[4]]
    expect(mixed).toHaveLength(8)
    expect(suggestDeadlineSeconds(mixed)).toBe(6360)
  })

  test('31 条有效样本、最早一条是极值 → 被 window = 30 排除（等于去掉最早一条重算）', () => {
    const records = [sample(0, 1), ...Array.from({ length: 30 }, (_, index) => sample(index + 1, (index + 1) * 10))]
    expect(records).toHaveLength(31)
    const withinWindow = suggestDeadlineSeconds(records.slice(-30))
    expect(withinWindow).toBe(20580)
    expect(suggestDeadlineSeconds(records.slice(1))).toBe(withinWindow)
    // 不排除那条极值（1 分钟）时 p95 会被拉低——证明 window 真的生效了。
    expect(suggestDeadlineSeconds(records, 31)).not.toBe(withinWindow)
  })
})

describe('时序硬约束：新一轮作废旧待投回执（0.20.0）', () => {
  test('运行中（无 turn/end）不投、不排静默计时器', async () => {
    const h = harness('running-no-end')
    await seed(h.ledgerPath)
    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 1 } })
    expect(h.timers).toHaveLength(0)
    expect(h.prompts).toHaveLength(0)
    expect(h.notifier.pending()).toEqual([])
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
  })

  test('静默期内开新一轮：旧待投账当场标 superseded、旧定时器取消，不投旧轮', async () => {
    const h = harness('supersede-on-turn-start')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).some(entry => entry.status === 'pending'), 'the old receipt to be captured')
    expect(h.timers).toHaveLength(1)
    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 2 } })
    expect(h.timers[0].cancelled).toBe(true)
    expect(h.notifier.pending()).toEqual([])
    const entries = await readOutbox(h.outboxPath)
    expect(entries).toHaveLength(1)
    expect(entries[0].status).toBe('abandoned')
    expect(entries[0].abandonedReason).toBe('superseded')
    // 旧定时器即使被强行触发也不投旧轮。
    await h.timers[0].fn()
    expect(h.prompts).toHaveLength(0)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
  })

  test('静默期内开新一轮后立即重启：reconcile 不补发旧轮（事件页核对兜底）', async () => {
    const h = harness('restart-after-new-turn')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).some(entry => entry.status === 'pending'), 'the old receipt to be captured')
    // 新一轮已开跑并结束，但旧进程没来得及在 turn/start 处把旧账标掉就重启了：盘上仍是旧 pending。
    const again = harness('restart-after-new-turn')
    again.controller.events = async () => ({
      records: [
        { event: { type: 'turn/start', seq: 20, time: 1, data: { turn: 2 } } },
        { event: { type: 'assistant/message', seq: 21, time: 1, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第二轮做完了。' }] } } } },
        { event: { type: 'turn/end', seq: 22, time: 1, data: { turn: 2, reason: { kind: 'completed' } } } },
      ],
      hasMore: false,
    })
    const report = await again.notifier.reconcile()
    expect(again.prompts).toHaveLength(0)
    expect(report.pending).toBe(0)
    const entries = await readOutbox(h.outboxPath)
    expect(entries[0].status).toBe('abandoned')
    expect(entries[0].abandonedReason).toBe('superseded')
  })

  test('deliver 投递前核对事件页：静默到点时该轮已不是最新结束轮 → 关闭不投旧账', async () => {
    const h = harness('stale-on-quiet')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).some(entry => entry.status === 'pending'), 'the old receipt to be captured')
    // 静默期内宿主已开了第 2 轮并结束；事件页能读到更新的轮次。
    h.controller.events = async () => ({
      records: [
        { event: { type: 'turn/start', seq: 20, time: 1, data: { turn: 2 } } },
        { event: { type: 'assistant/message', seq: 21, time: 1, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第二轮做完了。' }] } } } },
        { event: { type: 'turn/end', seq: 22, time: 1, data: { turn: 2, reason: { kind: 'completed' } } } },
      ],
      hasMore: false,
    })
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    const entries = await readOutbox(h.outboxPath)
    expect(entries[0].status).toBe('abandoned')
    expect(entries[0].abandonedReason).toBe('superseded')
  })

  test('reconcile 投递前核对事件页：盘上遗留的旧轮账已不是最新结束轮 → 关闭不投', async () => {
    const h = harness('stale-restart-reconcile')
    await seed(h.ledgerPath)
    await writeOutbox(h.outboxPath, [
      {
        receiptId: receiptIdOf('sess-1', 10),
        sessionId: 'sess-1',
        headSeq: 10,
        dispatcherSessionId: 'chief-1',
        turn: 1,
        endTime: 2_000_000,
        status: 'pending',
        attempts: 0,
        createdAt: 2_000_000,
      },
    ])
    h.controller.events = async () => ({
      records: [
        { event: { type: 'turn/start', seq: 20, time: 1, data: { turn: 2 } } },
        { event: { type: 'turn/end', seq: 22, time: 1, data: { turn: 2, reason: { kind: 'completed' } } } },
      ],
      hasMore: false,
    })
    const report = await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
    expect(report.closed).toBe(1)
    const entries = await readOutbox(h.outboxPath)
    expect(entries[0].status).toBe('abandoned')
    expect(entries[0].abandonedReason).toBe('superseded')
  })
})

describe('完成回执：只认台账里本插件派出去的会话', () => {
  test('台账外的会话（Bot 会话、别人开的会话）一个事件都不处理', async () => {
    const h = harness('whitelist')
    await seed(h.ledgerPath)
    await h.notifier.onEvent({ id: 'bot-7' }, { type: 'turn/start', data: { turn: 1 } })
    await h.notifier.onEvent({ id: 'bot-7' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    expect(h.timers).toHaveLength(0)
    expect(h.notifier.pending()).toEqual([])
    expect(h.prompts).toHaveLength(0)
  })

  test('不是 turn/start、turn/end 的事件直接忽略', async () => {
    const h = harness('other-events')
    await seed(h.ledgerPath)
    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'message/added' })
    await h.notifier.onEvent(undefined, { type: 'turn/end' })
    expect(h.timers).toHaveLength(0)
  })

  test('台账读不出来时如实出声，且不发（白名单判不了就不投）', async () => {
    const dirAsLedger = join(TMP_ROOT, 'notify-dir-as-ledger')
    await mkdir(dirAsLedger, { recursive: true })
    const logs: string[] = []
    const prompts: unknown[] = []
    const notifier = createDispatchNotifier({
      ledger: dirAsLedger,
      outboxPath: outboxFor('dir-as-ledger'),
      controllerOf: () => ({ resolveAgent: async () => ({ agent: { status: 'idle' } }), prompt: async () => true }) as never,
      setTimer: () => ({}),
      clearTimer: () => {},
      log: line => logs.push(line),
    })
    await endTurn(notifier, 1)
    expect(prompts).toHaveLength(0)
    expect(logs.some(line => line.includes('could not be read'))).toBe(true)
  })
})

describe('完成回执：防刷屏', () => {
  test('静默合并：一轮结束又来一轮，旧的静默期作废，只在最后安静下来时投一条', async () => {
    const h = harness('merge')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    expect(h.timers).toHaveLength(1)
    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 2 } })
    expect(h.timers[0].cancelled).toBe(true)
    expect(h.notifier.pending()).toEqual([])
    await endTurn(h.notifier, 2)
    expect(h.timers).toHaveLength(2)
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[1])
    expect(h.prompts).toHaveLength(1)
  })

  test('幂等①（同一实例）：同一段静默期只投一次', async () => {
    const h = harness('idempotent-once')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
  })

  test('幂等②（跨实例/重启）：台账上 notifiedAt 已覆盖这一段静默期，就不再投', async () => {
    const h = harness('idempotent-second-instance')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)

    // 新实例：内存里没有「投过」的记忆，只剩台账。
    const timers: Timer[] = []
    const second = createDispatchNotifier({
      ledger: h.ledgerPath,
      outboxPath: h.outboxPath,
      controllerOf: () => h.controller as unknown as HostCtx['sessionController'],
      now: h.clock,
      setTimer: (fn, ms) => {
        const timer: Timer = { ms, fn, cancelled: false }
        timers.push(timer)
        return timer
      },
      clearTimer: handle => {
        ;(handle as Timer).cancelled = true
      },
      log: () => {},
    })
    await endTurn(second, 1)
    await fire(timers[0])
    expect(h.prompts).toHaveLength(1)
  })

  test('终态已读免推：派活方若在等待期间已读过终态（lastReadSeq >= headSeq）→ 跳过投递，不塞 prompt，且记 notifiedAt', async () => {
    const h = harness('already-read-suppressed', { seq: 11 })
    // headSeq 是 seq - 1 = 10，台账已读到 10
    await seed(h.ledgerPath, { lastReadSeq: 10 })
    await endTurn(h.notifier, 1)
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])

    // 没有往派活方塞 prompt
    expect(h.prompts).toHaveLength(0)
    // 日志明确说明被抑制
    expect(h.logs.some(line => line.includes('receipt suppressed') && line.includes('lastReadSeq=10'))).toBe(true)
    // 台账已记上 notifiedAt
    const records = await readLedger(h.ledgerPath)
    expect(typeof records[0]?.notifiedAt).toBe('number')
  })

  test('终态已读免推：派活方只读到中间状态（lastReadSeq < headSeq）→ 仍正常投递回执', async () => {
    const h = harness('unread-delivered', { seq: 11 })
    // headSeq 是 seq - 1 = 10，台账只读到 9（落后于终态）
    await seed(h.ledgerPath, { lastReadSeq: 9 })
    await endTurn(h.notifier, 1)
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])

    // 正常投递回执
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
  })

  test('新一轮跑完可以再投一条（turn/start 清掉「已投过」）', async () => {
    const h = harness('next-turn')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)

    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 2 } })
    h.tick(60_000)
    await endTurn(h.notifier, 2)
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[1])
    expect(h.prompts).toHaveLength(2)
  })
})

describe('完成回执：投不出去的情形都不许抛', () => {
  test('派活方会话已销毁 → 跳过，不投、不记 notifiedAt', async () => {
    const h = harness('dispatcher-gone', { dispatcherGone: true })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('is gone'))).toBe(true)
    expect((await readLedger(h.ledgerPath))[0].notifiedAt).toBeUndefined()
  })

  test('台账行没有 dispatcherSessionId（这功能之前派的老单）→ 不发', async () => {
    const h = harness('no-dispatcher')
    await seed(h.ledgerPath, { dispatcherSessionId: undefined })
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('no dispatcherSessionId'))).toBe(true)
  })

  test('宿主拒收提示词 → 只出声，不记 notifiedAt（下一轮结束时还能再试）', async () => {
    const h = harness('prompt-throws', { promptThrows: true })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('did not go through'))).toBe(true)
    expect((await readLedger(h.ledgerPath))[0].notifiedAt).toBeUndefined()
  })

  test('宿主没有 sessionController.resolveAgent/prompt → 如实出声，不炸', async () => {
    const ledgerPath = ledgerFor('no-controller')
    await seed(ledgerPath)
    const logs: string[] = []
    const timers: Timer[] = []
    const notifier = createDispatchNotifier({
      ledger: ledgerPath,
      outboxPath: outboxFor('no-controller'),
      controllerOf: () => undefined,
      setTimer: (fn, ms) => {
        const timer: Timer = { ms, fn, cancelled: false }
        timers.push(timer)
        return timer
      },
      clearTimer: () => {},
      log: line => logs.push(line),
    })
    await endTurn(notifier, 1)
    await fire(timers[0])
    expect(logs.some(line => line.includes('no sessionController.resolveAgent/prompt'))).toBe(true)
  })
})

describe('完成回执：落盘与重启补投（receipt outbox）', () => {
  test('收工即记账：turn/end 当场把一条 pending 写进盘上的收件箱，投出去之后在同一份账上收口成 delivered', async () => {
    const h = harness('outbox-capture')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)

    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the receipt to be captured')
    const captured = await readOutbox(h.outboxPath)
    // 去重键认的是终态消息的 seq（不是 endTime：重启重扫拿不到同一个 endTime）。
    expect(captured[0].receiptId).toBe('sess-1@10')
    expect(captured[0].headSeq).toBe(10)
    expect(captured[0].mark).toBeUndefined()
    expect(captured[0].status).toBe('pending')
    expect(captured[0].attempts).toBe(0)
    expect(captured[0].dispatcherSessionId).toBe('chief-1')

    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    const after = await readOutbox(h.outboxPath)
    // 销账是就地更新，不是另记一条。
    expect(after).toHaveLength(1)
    expect(after[0].receiptId).toBe('sess-1@10')
    expect(after[0].status).toBe('delivered')
    expect(typeof after[0].deliveredAt).toBe('number')
  })

  test('普通正文无任何标记 → 照常落一条 pending 待投回执（不是 abandoned / no-mark）', async () => {
    const h = harness('outbox-no-mark', { lastText: '改完了，结论是 A。' })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the plain-text receipt to be recorded')
    const recorded = await readOutbox(h.outboxPath)
    expect(recorded[0].status).toBe('pending')
    expect(recorded[0].abandonedReason).toBeUndefined()
    expect(recorded[0].mark).toBeUndefined()
    expect(recorded[0].receiptId).toBe('sess-1@10')
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('delivered')
  })

  test('非正常收尾 → 当场记一条结局账并投出（delivered，ending=aborted）', async () => {
    const h = harness('outbox-not-completed', { lastText: '改完了，结论是 A。' })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'aborted')
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the end-of-turn receipt to be recorded')
    const recorded = await readOutbox(h.outboxPath)
    expect(recorded[0].status).toBe('delivered')
    expect(recorded[0].ending).toBe('aborted')
    expect(recorded[0].abandonedReason).toBeUndefined()
    expect(recorded[0].mark).toBe('')
    expect(h.prompts).toHaveLength(1)
    expect(textOf(h.prompts[0])).toContain('[DISPATCH ENDED: aborted]')
  })

  test('宿主读不了正文（没有 page）→ 仍落 pending 仅说明回执，不记 abandoned / unreadable', async () => {
    const h = harness('outbox-unreadable', { pageMissing: true })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the textless receipt to be recorded')
    const recorded = await readOutbox(h.outboxPath)
    expect(recorded[0].status).toBe('pending')
    expect(recorded[0].abandonedReason).toBeUndefined()
    expect(recorded[0].mark).toBeUndefined()
    // 读不到正文沿用 captureEnding 先例：headSeq 与去重键取收口时刻 endTime。
    expect(recorded[0].headSeq).toBe(2_000_000)
    expect(recorded[0].receiptId).toBe('sess-1@2000000')
    expect(h.logs.some(line => line.includes('cannot read a session'))).toBe(true)
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    expect(textOf(h.prompts[0])).toContain('ended normally')
    expect(textOf(h.prompts[0])).toContain('sess-1')
    expect((await readOutbox(h.outboxPath))[0].status).toBe('delivered')
  })

  test('投递失败：账上留 pending，按退避排重试；重试再失败累加 attempts、退避升档；成功即销账', async () => {
    const h = harness('outbox-retry', { promptFails: 2 })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the receipt to be captured')

    // 安静窗口到点：宿主拒收 ⇒ 欠着，排第一档退避（30 秒）。
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
    expect(h.timers).toHaveLength(2)
    expect(h.timers[1].ms).toBe(RECEIPT_BACKOFF_MS[0])

    // 第一次重试又被拒收 ⇒ attempts 记 1 次，退避升到第二档（60 秒）。
    await fire(h.timers[1])
    expect(h.prompts).toHaveLength(0)
    const bumped = await readOutbox(h.outboxPath)
    expect(bumped[0].status).toBe('pending')
    expect(bumped[0].attempts).toBe(1)
    expect(typeof bumped[0].lastAttemptAt).toBe('number')
    expect(h.timers).toHaveLength(3)
    expect(h.timers[2].ms).toBe(RECEIPT_BACKOFF_MS[1])

    // 第三次投出去了 ⇒ 销账，且重试定时器被摘掉（不常驻）。
    await fire(h.timers[2])
    expect(h.prompts).toHaveLength(1)
    const done = await readOutbox(h.outboxPath)
    expect(done[0].status).toBe('delivered')
    expect(h.timers).toHaveLength(3)
  })

  test('派活方已销毁 → 当场弃账（dispatcher-gone），不留着重试', async () => {
    const h = harness('outbox-dispatcher-gone', { dispatcherGone: true })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the receipt to be captured')

    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    const entries = await readOutbox(h.outboxPath)
    expect(entries[0].status).toBe('abandoned')
    expect(entries[0].abandonedReason).toBe('dispatcher-gone')
    // 没有排重试：对已销毁的会话重试只是空转。
    expect(h.timers).toHaveLength(1)
  })

  test('重启后补投：新进程内存里什么都没有，reconcile() 照样把上一轮欠的回执投出去', async () => {
    const h = harness('outbox-restart', { promptFails: 1 })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the receipt to be captured')
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(0)

    // 下一个宿主：同一个台账、同一个收件箱，只有内存是空的（installDispatchNotify 挂完监听就调这一步）。
    const again = harness('outbox-restart')
    const report = await again.notifier.reconcile()
    expect(again.prompts).toHaveLength(1)
    expect(report.delivered).toBe(1)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('delivered')
  })

  test('同一会话连跑两轮 turn/end：新终态把旧账顶成 superseded，账上只留 headSeq 最大的一条、且只投一次新结论', async () => {
    const h = harness('outbox-supersede')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the first receipt to be captured')

    // 第二轮收工：page 读到的是更新一条的末条（seq 20 > 10），旧账该被这一轮取代。
    h.controller.events = async () => ({
      records: [
        {
          event: {
            type: 'assistant/message',
            seq: 20,
            time: 1,
            data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '结论变了，是 B。' }] } },
          },
        },
        { event: { type: 'turn/end', seq: 22, time: 1, data: { turn: 2, reason: { kind: 'completed' } } } },
      ],
      hasMore: false,
    })
    await endTurn(h.notifier, 2)
    await waitFor(async () => (await readOutbox(h.outboxPath)).some(entry => entry.headSeq === 20), 'the superseding receipt to be captured')

    // 旧账被 superseded 收口，账上只留 headSeq 最大的一条 pending。
    const entries = await readOutbox(h.outboxPath)
    expect(entries.map(item => [item.receiptId, item.status, item.abandonedReason])).toEqual([
      ['sess-1@10', 'abandoned', 'superseded'],
      ['sess-1@20', 'pending', undefined],
    ])

    // 安静窗口到点：只投新结论这一次。
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[1])
    expect(h.prompts).toHaveLength(1)
    expect((h.prompts[0].content as { text: string }[])[0].text).toContain('结论变了，是 B。')
    const done = await readOutbox(h.outboxPath)
    expect(done.map(item => [item.receiptId, item.status, item.abandonedReason])).toEqual([
      ['sess-1@10', 'abandoned', 'superseded'],
      ['sess-1@20', 'delivered', undefined],
    ])
  })

  test('重试次数用尽 → 弃账（max-attempts），不再排定时器', async () => {
    const h = harness('outbox-max-attempts')
    await seed(h.ledgerPath)
    await writeOutbox(
      h.outboxPath,
      enqueueEntry([], {
        receiptId: receiptIdOf('sess-1', 10),
        sessionId: 'sess-1',
        headSeq: 10,
        dispatcherSessionId: 'chief-1',
        mark: '[DISPATCH DONE]',
        endTime: 2_000_000,
        status: 'pending',
        attempts: RECEIPT_MAX_ATTEMPTS,
        createdAt: 2_000_000,
      }),
    )

    const report = await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
    expect(report.abandoned).toBe(1)
    const entries = await readOutbox(h.outboxPath)
    expect(entries[0].status).toBe('abandoned')
    expect(entries[0].abandonedReason).toBe('max-attempts')
    expect(h.timers).toHaveLength(0)
  })

  test('末行写 [NEEDS USER]（旧标记）→ 只当正文原样送达，账上不写 mark', async () => {
    const h = harness('alias-needs-user', { lastText: '这事要你拍板。\n[NEEDS USER]' })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the receipt to be captured')
    const recorded = await readOutbox(h.outboxPath)
    expect(recorded[0].status).toBe('pending')
    expect(recorded[0].mark).toBeUndefined()
    h.tick(QUIET_WINDOW_MS)
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    const text = textOf(h.prompts[0])
    expect(text).toContain('这事要你拍板。\n[NEEDS USER]')
    expect(text.split('\n')[0]).not.toContain('[NEEDS USER]')
  })

  // 2026-12-22 用户拍板：deadline watch 整条功能移除。重启 reconcile 只接管 receipt；
  // 盘上遗留的 pending deadline 条目按普通数据留着，不投、不查、不改。
  test('重启 reconcile：只接管 receipt 的 pending；deadline 条目不再处理', async () => {
    const h = harness('restart-receipt-only')
    await seed(h.ledgerPath)
    await writeOutbox(
      h.outboxPath,
      [
        ...enqueueEntry([], {
          receiptId: receiptIdOf('sess-1', 10),
          sessionId: 'sess-1',
          headSeq: 10,
          dispatcherSessionId: 'chief-1',
          mark: '[DISPATCH DONE]',
          endTime: 2_000_000,
          status: 'pending',
          attempts: 0,
          createdAt: 2_000_000,
        }),
        ...enqueueDeadline([], {
          sessionId: 'sess-1',
          mark: '',
          endTime: 3_000_000,
          status: 'pending',
          attempts: 0,
          createdAt: 2_000_000,
          deadline: { dueAt: 3_000_000, intervalMs: 60_000 },
        }),
      ],
    )

    const report = await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(1)
    expect((h.prompts[0].content as { text: string }[])[0].text).toContain('改完了，结论是 A。')
    expect(report.delivered).toBe(1)
    const entries = await readOutbox(h.outboxPath)
    expect(entries.find(entry => entry.receiptId === 'sess-1@10')?.status).toBe('delivered')
    expect(entries.find(entry => entry.kind === 'deadline')?.status).toBe('pending')
  })

})

describe('完成回执：接线', () => {
  test('installDispatchNotify：宿主没有 on 时如实报一句并返回 undefined（其余工具照常）', () => {
    const warns: unknown[][] = []
    const original = console.warn
    console.warn = (...args: unknown[]) => {
      warns.push(args)
    }
    try {
      expect(installDispatchNotify({} as HostCtx)).toBeUndefined()
    } finally {
      console.warn = original
    }
    expect(warns.some(args => String(args[0]).includes('no `on`'))).toBe(true)
  })

  test('installDispatchNotify：挂上 session/event，到点真的投一条（真定时器，窗口压到 1ms）', async () => {
    const ledgerPath = ledgerFor('installed')
    const previousOutbox = process.env.DSH_WORKSESSION_CREATE_OUTBOX
    // 挂监听即补投一次盘上欠账（installDispatchNotify 里那次 reconcile）——指到本用例自己的账上，
    // 免得读到别人留下的收件箱。
    process.env.DSH_WORKSESSION_CREATE_OUTBOX = outboxFor('installed')
    await seed(ledgerPath)
    const prompts: Record<string, unknown>[] = []
    const handlers: { name: string; handler: (session: unknown, event: unknown) => void }[] = []
    const controller = {
      async resolveAgent(sessionId: string) {
        return { agent: { session: { id: sessionId, seq: 1 }, status: sessionId === 'chief-1' ? 'running' : 'idle' } }
      },
      async prompt(options: Record<string, unknown>) {
        prompts.push(options)
        return true
      },
      // 门四的读回通道（真宿主里是 sessionController.events）。
      async events() {
        return {
          records: [
            {
              event: {
                type: 'assistant/message',
                seq: 2,
                data: { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第三章复核完了。\n[DISPATCH DONE]' }] } },
              },
            },
          ],
          hasMore: false,
        }
      },
    }
    const ctx = {
      sessionController: controller,
      on: (name: string, handler: (session: unknown, event: unknown) => void) => {
        handlers.push({ name, handler })
      },
    } as unknown as HostCtx

    const notifier = installDispatchNotify(ctx, {
      ledger: ledgerPath,
      quietMs: 1,
    })
    expect(notifier).toBeDefined()
    expect(handlers).toHaveLength(1)
    expect(handlers[0].name).toBe('session/event')

    await handlers[0].handler({ id: 'sess-1' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
    // 监听器是 fire-and-forget（宿主事件面没人接返回值），只能等窗口到点后再断言投递结果。
    await new Promise(resolve => setTimeout(resolve, 50))
    if (previousOutbox === undefined) delete process.env.DSH_WORKSESSION_CREATE_OUTBOX
    else process.env.DSH_WORKSESSION_CREATE_OUTBOX = previousOutbox
    // 断言适配（LEAD 2026-12-20 批准）：挂监听那次 reconcile 会顺手做一次进度扫描，按 design
    // 「空闲超过 30 分钟无终态 → 疑似漏回执」给 seed 出来的旧单发一条探询是合法行为。
    // 被断言的产品语义不变：回执恰有一条，正文带 turn 3。
    const receipts = prompts.filter(prompt => (prompt.content as { text: string }[])[0].text.includes('turn 3'))
    expect(receipts).toHaveLength(1)
  })

  /** 构建产物的假宿主：注册表 + 事件面，够 create_session 走完一整单。 */
  function builtArtifact() {
    const tools = new Map<string, { execute: (args: Record<string, unknown>, exec?: unknown) => Promise<string> }>()
    const events: string[] = []
    const services = {
      tools: { register: (tool: { name: string }) => { tools.set(tool.name, tool as never) } },
      sessionController: {
        async create() { return { sessionId: 'sess-built' } },
        async prompt() { return true },
        async resolveAgent(sessionId: string) {
          // 派活人的会话要能被读出「正在跑哪个模型」，否则 create_session 按判据整单失败、不建会话。
          return { agent: { session: { id: sessionId, seq: 1, requestHeader: () => ({ config: { provider: 'magpie-gateway', model: 'group/pool' } }) }, status: 'idle' } }
        },
      },
      sessionTitle: { async rename() {} },
      workspaceRegistry: {
        get: () => ({ id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' }),
        async archiveSession() {},
      },
    }
    const ctx = {
      ...services,
      get: (name: string) => (services as Record<string, unknown>)[name],
      on: (name: string) => { events.push(name) },
    }
    applyBuilt(ctx as never)
    return { tools, events }
  }

  test('构建产物：create_session 把派活人的会话 id 记进台账，并把回执监听挂上 ctx', async () => {
    const ledgerPath = ledgerFor('built')
    const previous = process.env.DSH_WORKSESSION_CREATE_LEDGER
    const previousOutbox = process.env.DSH_WORKSESSION_CREATE_OUTBOX
    try {
      process.env.DSH_WORKSESSION_CREATE_LEDGER = ledgerPath
      process.env.DSH_WORKSESSION_CREATE_OUTBOX = outboxFor('built')
      const { tools, events } = builtArtifact()
      // 现在还会挂 tools/pre-execute（主会话防呆），回执监听仍必须挂上 session/event。
      expect(events).toContain('session/event')

      const spec = tools.get('create_session')
      if (spec === undefined) throw new Error('apply() registered no create_session tool')
      const text = await spec.execute(
        { title: '复核单', prompt: '跑一下第三章', workspace: 'ws-1' },
        { agent: { session: { id: 'chief-1' } } },
      )
      expect(text).toContain('sess-built')

      expect((await readLedger(ledgerPath))[0].dispatcherSessionId).toBe('chief-1')
    } finally {
      if (previous === undefined) delete process.env.DSH_WORKSESSION_CREATE_LEDGER
      else process.env.DSH_WORKSESSION_CREATE_LEDGER = previous
      if (previousOutbox === undefined) delete process.env.DSH_WORKSESSION_CREATE_OUTBOX
      else process.env.DSH_WORKSESSION_CREATE_OUTBOX = previousOutbox
    }
  })

  test('构建产物：台账够 5 条有效样本时，create_session 也不再建 deadline watch', async () => {
    const ledgerPath = ledgerFor('built-deadline')
    const previous = process.env.DSH_WORKSESSION_CREATE_LEDGER
    const previousOutbox = process.env.DSH_WORKSESSION_CREATE_OUTBOX
    try {
      process.env.DSH_WORKSESSION_CREATE_LEDGER = ledgerPath
      process.env.DSH_WORKSESSION_CREATE_OUTBOX = outboxFor('built-deadline')
      const minutes = [10, 20, 30, 40, 100]
      for (const [index, value] of minutes.entries()) {
        const at = 1_000_000 + index * 1_000
        await seed(ledgerPath, { sessionId: `sess-old-${index}`, dispatchedAt: at, notifiedAt: at + value * 60_000 })
      }
      const { tools } = builtArtifact()
      const spec = tools.get('create_session')
      if (spec === undefined) throw new Error('apply() registered no create_session tool')
      const text = await spec.execute(
        { title: '复核单', prompt: '跑一下第三章', workspace: 'ws-1' },
        { agent: { session: { id: 'chief-1' } } },
      )
      expect(text).not.toContain('deadline watch')
      expect(spec.description).not.toContain('deadline')
      expect(spec.description).not.toContain('schedule_create')
      expect(spec.description).not.toContain('schedule_edit')
      expect(text).not.toContain('schedule_create')
      expect(text).not.toContain('schedule_edit')
      const watch = (await readOutbox(outboxFor('built-deadline'))).find(entry => entry.kind === 'deadline')
      expect(watch).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.DSH_WORKSESSION_CREATE_LEDGER
      else process.env.DSH_WORKSESSION_CREATE_LEDGER = previous
      if (previousOutbox === undefined) delete process.env.DSH_WORKSESSION_CREATE_OUTBOX
      else process.env.DSH_WORKSESSION_CREATE_OUTBOX = previousOutbox
    }
  })

})

describe('投递串行化：同一张回执不会投两次', () => {
  /**
   * 事故形态（2026-12-12）：两条 reconcile pass 在成功标记落盘之前重叠，
   * 各自把同一条 pending 账投一次 —— 派活会话里同一张回执出现两次。
   * 这里把 prompt 压 30 ms，保证两次 pass 真的在投递窗口里重叠。
   */
  async function seedPending(h: ReturnType<typeof harness>): Promise<void> {
    await seed(h.ledgerPath)
    const originalPrompt = h.controller.prompt
    h.controller.prompt = async (options: Record<string, unknown>) => {
      await new Promise(resolve => setTimeout(resolve, 30))
      return originalPrompt(options)
    }
    await endTurn(h.notifier, 1)
    await waitFor(async () => (await readOutbox(h.outboxPath)).some(entry => entry.status === 'pending'), 'the receipt to land in the outbox')
  }

  test('两个并发 reconcile() 只投一次，第二个 pass 读到的是已投出的账', async () => {
    const h = harness('overlap-reconcile')
    await seedPending(h)

    const reports = await Promise.all([h.notifier.reconcile(), h.notifier.reconcile()])

    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    // 先跑的那个 pass 投出去，后跑的那个什么都不欠。
    expect(reports.map(report => report.delivered)).toEqual([1, 0])
    expect(reports.map(report => report.pending)).toEqual([0, 0])
    const after = await readOutbox(h.outboxPath)
    expect(after.filter(entry => entry.status === 'delivered')).toHaveLength(1)
    expect(after.filter(entry => entry.status === 'pending')).toHaveLength(0)
  })

  test('静默窗口到点与 reconcile() 同时启动，也只投一次', async () => {
    const h = harness('overlap-quiet')
    await seedPending(h)

    h.tick(QUIET_WINDOW_MS)
    await Promise.all([fire(h.timers[0]), h.notifier.reconcile()])

    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    const after = await readOutbox(h.outboxPath)
    expect(after.filter(entry => entry.status === 'delivered')).toHaveLength(1)
  })
})

describe('双实例并发投同一张回执只出一条通知', () => {
  test('两实例 requestId 相同，宿主去重后真正投递一条，台账去重视图与 outbox 各收敛为一', async () => {
    const name = 'dual-instance-dedup'
    const a = harness(name)
    const b = harness(name)
    await seed(a.ledgerPath)
    const origPrompt = a.controller.prompt
    a.controller.prompt = async (options: Record<string, unknown>) => {
      await new Promise(resolve => setTimeout(resolve, 30))
      return origPrompt(options)
    }
    await endTurn(a.notifier, 1)
    await waitFor(async () => (await readOutbox(a.outboxPath)).some(entry => entry.status === 'pending'), 'the pending receipt to land')

    // 模拟宿主 requestId 去重：命中返回 accepted:true（不抛错），未命中才真正投递。
    // 宿主证据：dsh-api-session-controller/src/commands.ts:348/374/389/403。
    const seen = new Set<unknown>()
    const allCalls: Record<string, unknown>[] = []
    const wrap = (h: ReturnType<typeof harness>) => {
      const base = h.controller.prompt
      h.controller.prompt = async (options: Record<string, unknown>) => {
        allCalls.push(options)
        if (seen.has(options.requestId)) return true
        seen.add(options.requestId)
        return base(options)
      }
    }
    wrap(a)
    wrap(b)
    await Promise.all([a.notifier.reconcile(), b.notifier.reconcile()])

    // A：两实例各调一次 prompt，且生成的 requestId 完全相等（稳定键生效）。
    const promptCallCount = allCalls.length
    expect(promptCallCount).toBe(2)
    expect(allCalls[0].requestId).toBe(allCalls[1].requestId)

    // B：宿主去重后真正投递恰好一条 —— 主诉「用户只收到一条通知」的直接证明。
    const deliveredCount = a.prompts.length + b.prompts.length
    expect(deliveredCount).toBe(1)

    // C：readLedger 按 sessionId 去重的视图里恰好一条 notifiedAt。
    const ledger = await readLedger(a.ledgerPath)
    const notifiedRows = ledger.filter(row => row.sessionId === 'sess-1' && typeof row.notifiedAt === 'number')
    expect(notifiedRows).toHaveLength(1)

    // D：outbox 只有一条 delivered。
    const outbox = await readOutbox(a.outboxPath)
    expect(outbox.filter(entry => entry.status === 'delivered')).toHaveLength(1)

    // E：台账原始追加行数 >=2 是已接受的无害副作用（写层追加、读层去重），
    //    只输出读数供 evidence-table §G 留痕，不作失败判据。
    const rawLedger = await (await import('node:fs/promises')).readFile(a.ledgerPath, 'utf8')
    const rawNotifiedLines = rawLedger.split(String.fromCharCode(10)).filter(line => line.includes('"notifiedAt"')).length
    console.log('DUAL promptCallCount=', promptCallCount, 'deliveredCount=', deliveredCount, 'rawNotifiedLines=', rawNotifiedLines)
  })
})

describe('结局回执：不读正文、幂等与补投', () => {
  test('不读正文：宿主给不出 sessionController.events 也照投（结局的事实来自 turn/end）', async () => {
    const h = harness('ending-nopage', { pageMissing: true })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'error')
    expect(h.prompts).toHaveLength(1)
    const text = textOf(h.prompts[0])
    expect(text.split('\n')[0]).toContain('[DISPATCH ENDED: error]')
    // 没有正文可读 ⇒ 不写半成品行，但结论句与下一步照旧。
    expect(text).not.toContain('last output (may be partial)')
    expect(text).toContain('结局已终')
  })

  test('半成品行：读得到末条文本就带一行；旧标记只当正文原样带出，不再据此省略', async () => {
    const partial = harness('ending-partial', { lastText: '改到一半：第三章还没合并。' })
    await seed(partial.ledgerPath)
    await endTurn(partial.notifier, 1, 'interrupted')
    expect(textOf(partial.prompts[0])).toContain('last output (may be partial): 改到一半：第三章还没合并。')

    const marked = harness('ending-partial-mark', { lastText: '[DISPATCH DONE]\n后面还有正文' })
    await seed(marked.ledgerPath)
    await endTurn(marked.notifier, 1, 'interrupted')
    const text = textOf(marked.prompts[0])
    expect(text).toContain('[DISPATCH ENDED: interrupted]')
    expect(text).toContain('last output (may be partial): [DISPATCH DONE]')
  })

  test('派活方在等待期间已读过转录也照投：终态已读免推只对完成回执', async () => {
    const h = harness('ending-read')
    await seed(h.ledgerPath, { lastReadSeq: 99 })
    await endTurn(h.notifier, 1, 'aborted')
    expect(h.prompts).toHaveLength(1)
    expect(h.logs.some(line => line.includes('receipt suppressed'))).toBe(false)
  })

  test('派活方会话已销毁 → 记 abandoned（dispatcher-gone），不投也不排重试', async () => {
    const h = harness('ending-gone', { dispatcherGone: true })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'aborted')
    await waitFor(async () => (await readOutbox(h.outboxPath)).length === 1, 'the end-of-turn receipt to be recorded')
    expect(h.prompts).toHaveLength(0)
    expect(h.timers).toHaveLength(0)
    const recorded = await readOutbox(h.outboxPath)
    expect(recorded[0].status).toBe('abandoned')
    expect(recorded[0].abandonedReason).toBe('dispatcher-gone')
  })

  test('投不出去 → 账留 pending 并按退避排一次重试（不等下次宿主启动）', async () => {
    const h = harness('ending-retry', { promptFails: 1 })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'aborted')
    expect(h.prompts).toHaveLength(0)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
    expect(h.timers).toHaveLength(1)
    expect(h.timers[0].ms).toBe(RECEIPT_BACKOFF_MS[0])
    await fire(h.timers[0])
    expect(h.prompts).toHaveLength(1)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('delivered')
  })

  test('同一单旧结局还欠着又异常收尾一次 → 旧账被顶掉（superseded），只投最新那条', async () => {
    const h = harness('ending-latest', { promptFails: 1 })
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'interrupted')
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
    h.tick(1_000)
    await endTurn(h.notifier, 2, 'aborted')
    const entries = await readOutbox(h.outboxPath)
    expect(entries).toHaveLength(2)
    expect(entries.find(entry => entry.status === 'abandoned')?.abandonedReason).toBe('superseded')
    expect(entries.find(entry => entry.status === 'delivered')?.ending).toBe('aborted')
    expect(h.prompts).toHaveLength(1)
    expect(textOf(h.prompts[0])).toContain('[DISPATCH ENDED: aborted]')
  })

  test('重启补投：盘上留一条 pending 结局账 → reconcile 投出并结清', async () => {
    const h = harness('ending-reconcile')
    await seed(h.ledgerPath)
    const endTime = 1_900_000
    await writeOutbox(h.outboxPath, [
      {
        receiptId: receiptIdOf('sess-1', endTime),
        sessionId: 'sess-1',
        headSeq: endTime,
        dispatcherSessionId: 'chief-1',
        mark: '',
        turn: 3,
        reason: 'aborted',
        ending: 'aborted',
        endTime,
        status: 'pending',
        attempts: 0,
        createdAt: endTime,
      },
    ])
    const report = await h.notifier.reconcile()
    expect(report.delivered).toBe(1)
    expect(h.prompts).toHaveLength(1)
    expect(textOf(h.prompts[0])).toContain('[DISPATCH ENDED: aborted]')
    expect((await readOutbox(h.outboxPath))[0].status).toBe('delivered')
  })

  test('账上已经结清（delivered）→ 同一张结局账不再重投', async () => {
    const h = harness('ending-idempotent')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'error')
    expect(h.prompts).toHaveLength(1)
    // 同一时刻再来一次结局（同 receiptId）：账上已结清 ⇒ 幂等早退，不投第二遍。
    await h.notifier.onEvent({ id: 'sess-1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
    expect(h.prompts).toHaveLength(1)
  })

  test('结局回执不写 notifiedAt（不让 deadline 样本掺短时长），完成回执照旧写', async () => {
    const h = harness('ending-notified')
    await seed(h.ledgerPath)
    await endTurn(h.notifier, 1, 'aborted')
    const ledger = await readLedger(h.ledgerPath)
    expect(ledger.every(row => typeof row.notifiedAt !== 'number')).toBe(true)
  })
})
