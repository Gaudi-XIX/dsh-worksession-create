// 冒烟测试：加载**构建产物** index.js（不是源码），用假 ctx 验证注册形状与端到端行为。
// 跑之前先 `bun run build`。宿主 SDK 由 tsconfig paths 指到 test/stubs/dsh-tools.ts。
// 台账落点被指到 .tmp 下：本测试**不许**碰用户真实的 $DSH_HOME/worksession-create（见 beforeAll）。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)
import { apply, inject, name } from '../index.js'
import { realShapedEvents } from './fixtures/events'

type Spec = {
  name: string
  description: string
  parameters: Record<string, { type: string; required?: boolean; description?: string }>
  execute: (args: Record<string, unknown>, exec?: unknown) => Promise<string>
}

const TMP_ROOT = uniqueTmpRoot('plugin')
const AMBIENT_LEDGER = join(TMP_ROOT, 'plugin-test-ledger.jsonl')
const previousLedger = process.env.DSH_WORKSESSION_CREATE_LEDGER
// 回执落盘账（src/outbox.ts）：apply() 挂完监听会补投一次盘上欠着的回执。冒烟测试把它指到自己的空账上，
// 既不读真宿主留下的收件箱，也不与别的测试共用 .tmp 里同一份账。
const AMBIENT_OUTBOX = join(TMP_ROOT, 'plugin-test-outbox.json')
const previousOutbox = process.env.DSH_WORKSESSION_CREATE_OUTBOX
// 启动选项配置（src/config.ts）：首次加载会在配置落点写一份注释模板。冒烟测试把它指到 .tmp 下，
// 不许在真 $DSH_HOME 里留东西。
const AMBIENT_LAUNCH_OPTIONS = join(TMP_ROOT, 'plugin-test-launch-options.json')
const previousLaunchOptions = process.env.DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS
// 启动自检（src/autoresume.ts）默认会在 apply() 后延迟 6 秒读真盘并投递。冒烟测试不许碰真会话，
// 整段跑在关闭开关下：apply() 连定时器都不会注册。
const previousAutoResume = process.env.DSH_AUTORESUME_DISABLE

type Calls = { create: Record<string, unknown>[]; prompt: Record<string, unknown>[]; rename: unknown[][]; archive: unknown[][]; page: Record<string, unknown>[]; approval: unknown[][] }

// 派活人的会话：create_session 建会话前要读它正在跑的模型，读不到就整单失败、不建会话。
// 冒烟测试里固定成一组免费池读数，好让「钉模型」这一环有东西可读（要考读不到的场景，用 options.dispatcherHeaderUnreadable）。
const DISPATCHER_ID = 'session-bot-1'
const DISPATCHER_HEADER = { provider: 'magpie-gateway', model: 'group/pool', reasoningEffort: 'high' }
const DISPATCHER_EXEC = { agent: { session: { id: DISPATCHER_ID } } }

function load(options: { viaGetOnly?: boolean; events?: unknown[]; noPage?: boolean; agentStatus?: string; dispatcherHeaderUnreadable?: boolean; workspaces?: { id: string; title?: string; path: string }[] } = {}): { spec: Spec; tools: Map<string, Spec>; calls: Calls } {
  const tools = new Map<string, Spec>()
  const calls: Calls = { create: [], prompt: [], rename: [], archive: [], page: [], approval: [] }
  const controller: Record<string, unknown> = {
    async create(o: Record<string, unknown>) { calls.create.push(o); return { sessionId: 'sess-9' } },
    async prompt(o: Record<string, unknown>) { calls.prompt.push(o); return true },
    async resolveAgent(sessionId: string) {
      const header = options.dispatcherHeaderUnreadable === true ? {} : { requestHeader: () => ({ config: DISPATCHER_HEADER }) }
      return { agent: { session: { id: sessionId, seq: 42, append(type: string, data: unknown) { calls.approval.push([type, data]) }, ...header }, ...(options.agentStatus === undefined ? {} : { status: options.agentStatus }) } }
    },
  }
  if (options.noPage !== true) {
    controller.events = async (o: Record<string, unknown>) => {
      calls.page.push(o)
      return { records: (options.events ?? realShapedEvents()).map(event => ({ event })), hasMore: false }
    }
  }
  const services = {
    // 工具调用一律带上「派活人」这份执行上下文：真宿主在 exec.agent.session.id 里给这个身份，
    // 冒烟测试没有真会话，就固定喂 DISPATCHER_EXEC（用例自己传 exec 时以它为准）。
    tools: {
      register: (tool: Spec) => {
        tools.set(tool.name, { ...tool, execute: (args: Record<string, unknown>, exec?: unknown) => tool.execute(args, exec ?? DISPATCHER_EXEC) })
      },
    },
    sessionController: controller,
    sessionTitle: { async rename(session: unknown, title: string) { calls.rename.push([session, title]) } },
    commands: { async execute(_agent: unknown, _line: string) { return { result: { kind: 'success' } } } },
    workspaceRegistry: {
      get: (id: string) => {
        const all = [{ id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' }, ...(options.workspaces ?? [])]
        return all.find(w => w.id === id)
      },
      resolveByPath: () => undefined,
      list: () => [{ id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' }, ...(options.workspaces ?? [])],
      async archiveSession(id: string, o: unknown) { calls.archive.push([id, o]) },
    },
  }
  // viaGetOnly：服务只挂 ctx.get，不挂 ctx 属性——真实第三方插件的形态（只 inject tools）。
  // `on` 是宿主事件面（完成回执挂在这上面），假 ctx 也得给：缺了只会打一句「挂不上回执」的警告。
  const on = (_name: string, _handler: (session: unknown, event: unknown) => void) => undefined
  const ctx = options.viaGetOnly
    ? { get: (n: string) => (services as Record<string, unknown>)[n], on }
    : { ...services, get: (n: string) => (services as Record<string, unknown>)[n], on }
  apply(ctx as never)
  const spec = tools.get('create_session')
  if (spec === undefined) throw new Error('apply() registered no create_session tool')
  return { spec, tools, calls }
}

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
  await rm(AMBIENT_LEDGER, { force: true })
  await rm(AMBIENT_OUTBOX, { force: true })
  await rm(AMBIENT_LAUNCH_OPTIONS, { force: true })
  // 既有用例大量显式传 workspace/folder 来测别的语义；给它们一份开启可变工作区的环境配置。
  await writeFile(AMBIENT_LAUNCH_OPTIONS, JSON.stringify({
    model: '', effort: '', permission: 'danger-full-access', preset: 'auto',
    team_mode: false, workspace: '', folder: '', workDir: '', allowVariableWorkspace: true,
  }), 'utf8')
  process.env.DSH_WORKSESSION_CREATE_LEDGER = AMBIENT_LEDGER
  process.env.DSH_WORKSESSION_CREATE_OUTBOX = AMBIENT_OUTBOX
  process.env.DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS = AMBIENT_LAUNCH_OPTIONS
  process.env.DSH_AUTORESUME_DISABLE = '1'
})

afterAll(async () => {
  if (previousLedger === undefined) delete process.env.DSH_WORKSESSION_CREATE_LEDGER
  else process.env.DSH_WORKSESSION_CREATE_LEDGER = previousLedger
  if (previousOutbox === undefined) delete process.env.DSH_WORKSESSION_CREATE_OUTBOX
  else process.env.DSH_WORKSESSION_CREATE_OUTBOX = previousOutbox
  if (previousLaunchOptions === undefined) delete process.env.DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS
  else process.env.DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS = previousLaunchOptions
  if (previousAutoResume === undefined) delete process.env.DSH_AUTORESUME_DISABLE
  else process.env.DSH_AUTORESUME_DISABLE = previousAutoResume
  // 自测自清：只删本文件这次运行取的临时根（三本环境账都在它下面）。
  await rm(TMP_ROOT, { force: true, recursive: true })
})

describe('插件清单', () => {
  test('只 inject tools：其余平台服务走 ctx.get 宽容路径', () => {
    expect(name).toBe('dsh-worksession-create')
    expect(inject).toEqual(['tools'])
  })

  test('注册四个工具：派送、读回、台账一览、给已存在会话补话', () => {
    const { tools } = load()
    expect([...tools.keys()].sort()).toEqual(['create_session', 'list_dispatched_sessions', 'read_session_transcript', 'session_message'])
  })

  test('create_session 参数齐全且必填项正确', () => {
    const { spec } = load()
    expect(spec.name).toBe('create_session')
    expect(Object.keys(spec.parameters).sort()).toEqual(['effort', 'folder', 'model', 'permission', 'preset', 'prompt', 'requires', 'return_to', 'team_mode', 'title', 'workspace'])
    expect(spec.parameters.title.required).toBe(true)
    expect(spec.parameters.prompt.required).toBe(true)
    expect(spec.parameters.workspace.required).toBeUndefined()
    expect(spec.parameters.folder.required).toBeUndefined()
    expect(spec.parameters.team_mode.type).toBe('boolean')
    expect(spec.parameters.effort.type).toBe('string')
  })

  // 负向断言：deadline watch 已移除，工具说明里不许再出现 deadline / schedule 兜底口径。
  test('create_session 的工具说明不再提 deadline 兜底或 schedule', () => {
    const { spec } = load()
    expect(spec.description).not.toContain('deadline')
    expect(spec.description).not.toContain('schedule_create')
    expect(spec.description).not.toContain('schedule_edit')
    expect(spec.description).not.toContain('RRULE:FREQ=DAILY')
  })
})

describe('工具文案与实现对齐（构建产物）', () => {
  test('read_session_transcript：full 只绕过在途限流，不改变返回条数或截断，要更多内容用更大的 last（1..200）', () => {
    const { tools } = load()
    const spec = tools.get('read_session_transcript') as Spec
    const fullDesc = spec.parameters.full.description ?? ''
    expect(spec.description).toContain('`full: true` only bypasses the in-flight read throttle')
    expect(spec.description).toContain('it does not change how many messages are returned or the truncation')
    expect(spec.description).toContain('larger `last` (1..200)')
    expect(fullDesc).toMatch(/only bypasses the in-flight read throttle/i)
    expect(fullDesc).toContain('does not change how many messages are returned or the truncation')
    expect(fullDesc).toContain('larger `last` (1..200)')
    for (const text of [spec.description, fullDesc]) {
      expect(text).not.toMatch(/full transcript|full text|取全文|看全文|explicitly asked/i)
    }
  })

  test('list_dispatched_sessions：full 只绕过在途限流，不改变返回内容，要看更多用 limit/all', () => {
    const { tools } = load()
    const spec = tools.get('list_dispatched_sessions') as Spec
    const fullDesc = spec.parameters.full.description ?? ''
    expect(spec.description).toContain('`full: true` only bypasses the in-flight list throttle')
    expect(spec.description).toContain('it does not change what the list returns')
    expect(spec.description).toContain('`limit` (1..20)')
    expect(spec.description).toContain('`all: true`')
    expect(fullDesc).toMatch(/only bypasses the in-flight list throttle/i)
    expect(fullDesc).toContain('does not change what the list returns')
    expect(fullDesc).toContain('`limit` (1..20)')
    expect(fullDesc).toContain('`all: true`')
    for (const text of [spec.description, fullDesc]) {
      expect(text).not.toMatch(/full transcript|full text|取全文|看全文|explicitly asked/i)
    }
  })

  test('create_session 的 permission 说明：省略不再写成固定 danger-full-access，而是按参数/配置/宿主能力规则', () => {
    const { spec } = load()
    const base = spec.description
    const permDesc = spec.parameters.permission.description ?? ''
    expect(base).toContain('A non-empty `permission` argument wins; otherwise a non-default `permission` in `launch-options.json` is used')
    expect(base).toContain('When the argument is omitted and the config keeps the built-in default, the plugin requests `danger-full-access` if the host has `commands.execute`')
    expect(base).toContain('the Session runs at the host default, reported in `permissionNote`')
    expect(base).toContain('A non-empty `permission` argument (even `danger-full-access`) or a non-default config value fails with `host-missing` when the host lacks `commands.execute`')
    expect(base).not.toContain('an omitted `permission` opens the Session at `danger-full-access`')
    expect(permDesc).toContain('Precedence: a non-empty `permission` argument > a non-empty non-default `permission` in `launch-options.json` > built-in default `danger-full-access`')
    expect(permDesc).toContain('no preset is set and the Session runs at the host default, reported in `permissionNote`')
    expect(permDesc).toContain('fails with `host-missing` and no Session is made when the host lacks `commands.execute`')
    expect(permDesc).toContain('pinned to `never`')
    expect(permDesc).toContain('host Session record is the authority on what actually took effect')
    expect(permDesc).not.toMatch(/Omit it and the Session is opened at `danger-full-access`|a preset is chosen only when this is given/i)
  })

  test('create_session 的 return_to 说明：完成与结局回执、可选 Bot 身份、台账 dispatcherSessionId、effort/agy 参照目标', () => {
    const { spec } = load()
    const base = spec.description
    const ret = spec.parameters.return_to.description ?? ''
    expect(base).toContain('Both completion receipts and abnormal-ending receipts go to that target')
    expect(base).toContain('optional DSBot identity row (`dsh-worksession-create/dsbot`)')
    expect(base).toContain('ledger\'s `dispatcherSessionId`')
    expect(base).toContain('effort fallback and the agy-provider check')
    expect(ret).toContain('Both completion receipts and abnormal-ending receipts go to this target')
    expect(ret).toContain('Bot\'s id, name, role, alias, or current Session id')
    expect(ret).toContain('`dsh-worksession-create/dsbot`')
    expect(ret).toContain('ledger\'s `dispatcherSessionId`')
    expect(ret).toContain('effort fallback and the agy-provider check')
    expect(ret).toContain('opaque `dispatcherRef`')
    expect(ret).toContain('abandoned `dispatcher-gone`')
    expect(ret).not.toContain('Session id to receive the completion receipt (a `session-…` id)')
  })

  test('create_session 工具说明只保留参数事实、能力说明与自动回执要求，不预置主控角色或派单流程', async () => {
    const { spec } = load()
    const desc = spec.description
    // 真实说明仍在：参数、预设、权限、回执；0.20.0 起不要求任何终态标记。
    expect(desc).toContain('Start a new Session in a DSH workspace or an existing working folder you name')
    expect(desc).toContain('`preset` is normally omitted')
    expect(desc).toContain('`permission` is also normally omitted')
    expect(desc).toContain('Both completion receipts and abnormal-ending receipts go to that target')
    expect(desc).toContain('no terminal mark is required in the reply')
    expect(desc).toContain('a short mechanical note naming the Session id')
    expect(desc).toContain('A new turn supersedes any pending receipt from an earlier turn')
    expect(desc).not.toContain('[DISPATCH DONE]')
    expect(desc).not.toContain('[DISPATCH BLOCKED]')
    expect(desc).not.toContain('The plugin appends the mark requirement')
    expect(desc).not.toContain('must write exactly one terminal mark')
    // 不再携带角色、派单门槛或交付流程指令；源码与重建产物同样干净。
    const forbidden = /主控会话|先自问三句|派会话前|只有主控会话能派|交清单给主控|先别提交|DISPATCH_CHECKLIST|派出去就管到底|值不值得做|谁收口提交|改完→测过→本地 commit|三条不全就别派|只回摘要\+路径/
    expect(desc).not.toMatch(forbidden)
    const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8')
    const built = await readFile(new URL('../index.js', import.meta.url), 'utf8')
    expect(source).not.toMatch(forbidden)
    expect(built).not.toMatch(forbidden)
  })

  test('session_message 说明按 running/idle/unreported 如实分流', () => {
    const { tools } = load()
    const spec = tools.get('session_message') as Spec
    expect(spec.description).toContain('The result states the delivery mode actually used and the state the harness reported (running, idle, or unreported); only a running Session is reported as steered.')
    expect(spec.parameters.message.description).toContain('queued back into the same Session for its next turn (mode "queue")')
    expect(spec.parameters.message.description).toContain('If the harness does not report the state, the message is sent with "steer" and the result says the state is unknown.')
    expect(spec.parameters.message.description).not.toContain('terminal mark')
    expect(spec.description).not.toContain('terminal mark')
  })

  test('README 与构建产物：读回/回执不再承诺取全文/full text，明说读回原文与单条最多显示前 2000 字符及总长度', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
    // README 两处读回承诺都改成真实能做到的说明。
    expect(readme).toContain('单条消息最多显示前 2000 字符；超出时截断，并在末尾标出该条的总长度。')
    expect(readme).toContain('最多 12000 字符；超出会截断，并提示用 `read_session_transcript` 读回该会话的原文——读回时单条消息最多显示前 2000 字符，并在末尾标出该条总长度；超出部分不会显示。')
    expect(readme).not.toMatch(/取全文|看全文|全文|full[\s-]*text|full transcript/i)

    // 构建产物：旧的取全文 / full text 承诺已不在；新指针保留 2000 / 12000 的真实上限。
    const built = await readFile(new URL('../index.js', import.meta.url), 'utf8')
    expect(built).not.toMatch(/取全文|看全文|全文|for full text|full[\s-]*text|full transcript/i)
    expect(built).toContain("call read_session_transcript to read back this Session's messages: each message shows at most its first ${MESSAGE_CLIP} characters and its total length")
    expect(built).toContain('可用 read_session_transcript 读回该会话的原文（单条最多显示前 ${MESSAGE_CLIP} 字符并标出总长度）。')
  })
})

describe('端到端（构建产物）', () => {
  test('folder 落位：建会话 → 改名 → 投递，返回带 session id 的说明（映射到所属工作区）', async () => {
    const dir = await mkdtemp(join(TMP_ROOT, 'dsc-'))
    try {
      const { spec, calls } = load({ workspaces: [{ id: 'ws-dir', title: '目录工作区', path: dir }] })
      const text = await spec.execute({ title: '投标跟进', prompt: '把 XX 做完', folder: dir })
      expect(calls.create).toEqual([{ workspaceId: 'ws-dir', agentPreset: 'standard' }])
      expect(calls.create[0]).not.toHaveProperty('cwd')
      expect(calls.rename[0][1]).toBe('投标跟进')
      expect(calls.prompt[0]).toMatchObject({ sessionId: 'sess-9', mode: 'queue' })
      expect(text).toContain('sess-9')
      expect(text).toContain('投标跟进')
      expect(text).toContain('Recorded in the dispatch ledger')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // 2026-12-30：构建产物投递时自动追加最终回复格式要求段（见 RECEIPT_FORMAT_NOTE）；终态标记要求不恢复。
  test('A2 构建产物投递文本 = 原 prompt + 自动格式要求段：无终态标记要求', async () => {
    const dir = await mkdtemp(join(TMP_ROOT, 'dsc-'))
    try {
      const { spec, calls } = load({ workspaces: [{ id: 'ws-dir', title: '目录工作区', path: dir }] })
      const prompt = '把 XX 做完'
      await spec.execute({ title: 't', prompt, folder: dir })
      const sent = (calls.prompt[0].content as { text: string }[])[0].text
      expect(sent.startsWith(prompt)).toBe(true)
      expect(sent).toContain('【最终回复格式（插件自动附上，回执按此取材）】')
      expect(sent).toContain('[DISPATCH DETAILS]')
      // 旧的终态标记要求不恢复。
      expect(sent).not.toContain('[DISPATCH DONE]')
      expect(sent).not.toContain('[回执要求]')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('workspace 落位', async () => {
    const { spec, calls } = load()
    const text = await spec.execute({ title: 't', prompt: 'p', workspace: 'ws-1' })
    expect(calls.create).toEqual([{ workspaceId: 'ws-1', agentPreset: 'standard' }])
    expect(text).toContain('投标')
  })

  test('受限权限原样下发，建会话后把审批策略压成 never', async () => {
    const { spec, calls } = load()
    const text = await spec.execute({ title: 't', prompt: 'p', workspace: 'ws-1', permission: 'workspace-write' })
    expect(text).toContain('permission workspace-write')
    expect(text).not.toContain('overridden')
    expect(calls.create).toEqual([{ workspaceId: 'ws-1', agentPreset: 'standard' }])
    expect(calls.approval).toEqual([['approval/policy', { policy: 'never' }]])
  })

  test('服务只挂 ctx.get 时照样注册并跑通（真实第三方插件形态）', async () => {
    const { spec, calls } = load({ viaGetOnly: true })
    const text = await spec.execute({ title: 't', prompt: 'p', workspace: 'ws-1' })
    expect(calls.create).toEqual([{ workspaceId: 'ws-1', agentPreset: 'standard' }])
    expect(calls.prompt).toHaveLength(1)
    expect(text).toContain('sess-9')
  })

  test('服务晚到：加载时 ctx.get 全给不出，工具调用时现解析仍跑通', async () => {
    const tools = new Map<string, Spec>()
    const calls: Calls = { create: [], prompt: [], rename: [], archive: [], page: [], approval: [] }
    const services: Record<string, unknown> = {
      tools: { register: (tool: Spec) => { tools.set(tool.name, tool) } },
      sessionController: {
        async create(o: Record<string, unknown>) { calls.create.push(o); return { sessionId: 'sess-late' } },
        async prompt(o: Record<string, unknown>) { calls.prompt.push(o); return true },
        async resolveAgent(sessionId: string) { return { agent: { session: { id: sessionId, seq: 42, append(type: string, data: unknown) { calls.approval.push([type, data]) }, requestHeader: () => ({ config: DISPATCHER_HEADER }) } } } },
      },
      sessionTitle: { async rename() { return undefined } },
      workspaceRegistry: {
        get: (id: string) => (id === 'ws-1' ? { id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' } : undefined),
        resolveByPath: () => undefined,
        async archiveSession(id: string, o: unknown) { calls.archive.push([id, o]) },
      },
    }
    // ready=false 模拟「加载早于服务就绪」：apply() 时 get 一律 undefined。
    let ready = false
    const ctx = {
      tools: { register: (tool: Spec) => { tools.set(tool.name, tool) } },
      get: (n: string) => (ready ? services[n] : undefined),
    }
    apply(ctx as never)
    ready = true
    const text = await (tools.get('create_session') as Spec).execute({ title: 't', prompt: 'p', workspace: 'ws-1' }, DISPATCHER_EXEC)
    expect(calls.create).toEqual([{ workspaceId: 'ws-1', agentPreset: 'standard' }])
    expect(calls.prompt).toHaveLength(1)
    expect(text).toContain('sess-late')
  })

  test('对外文案只陈述已发生的事：不说「它现在正在干」', async () => {
    const { spec } = load()
    const text = await spec.execute({ title: 't', prompt: 'p', workspace: 'ws-1' })
    expect(text).toContain('The prompt is queued in the Session.')
    expect(text).not.toContain('working on it now')
    expect(spec.parameters.prompt.description ?? '').not.toContain('right away')
  })

  test('参数不成立时返回可读错误，且不建会话', async () => {
    const { spec, calls } = load()
    expect(await spec.execute({ title: 't', prompt: 'p' })).toContain('Could not start the Session')
    expect(await spec.execute({ title: 't', prompt: 'p', folder: 'x', workspace: 'y' })).toContain('Could not start the Session')
    expect(calls.create).toHaveLength(0)
  })

  test('投递失败时归档孤儿会话并如实报错', async () => {
    const tools = new Map<string, Spec>()
    const archived: unknown[][] = []
    const ctx = {
      tools: { register: (tool: Spec) => { tools.set(tool.name, tool) } },
      sessionController: {
        async create() { return { sessionId: 'orphan-1' } },
        async prompt() { throw new Error('no agent') },
        async resolveAgent() { return { agent: { session: { requestHeader: () => ({ config: DISPATCHER_HEADER }) } } } },
      },
      sessionTitle: { async rename() { return undefined } },
      workspaceRegistry: {
        get: (id: string) => ({ id, title: 'w', path: 'F:\\workspaces\\w' }),
        resolveByPath: () => undefined,
        async archiveSession(id: string, o: unknown) { archived.push([id, o]) },
      },
    }
    apply(ctx as never)
    const spec = tools.get('create_session') as Spec
    const text = await spec.execute({ title: 't', prompt: 'p', workspace: 'w' }, DISPATCHER_EXEC)
    expect(text).toContain('Could not start the Session')
    expect(archived).toEqual([['orphan-1', { stopActivity: true }]])
  })
})

describe('给已存在的会话补一条消息（构建产物）', () => {
  test('宿主报 running：只投一条 steer prompt，不建会话；回执才说 Steered，并说已插进正在跑的那一轮', async () => {
    const { tools, calls } = load({ agentStatus: 'running' })
    const text = await (tools.get('session_message') as Spec).execute({ sessionId: 'sess-live', message: '别把契约文件漏掉' })
    expect(calls.create).toHaveLength(0)
    expect(calls.prompt).toHaveLength(1)
    expect(calls.prompt[0]).toMatchObject({ sessionId: 'sess-live', mode: 'steer', content: [{ type: 'text', text: '别把契约文件漏掉' }] })
    expect(text).toContain('Steered a message into Session sess-live')
    expect(text).toContain('The harness reports this Session as still running')
    expect(text).toContain('The host spliced it into the turn that is running (mode "steer")')
    expect(text).toContain('the terminal receipt will arrive by itself when the Session finishes')
    expect(text).not.toContain('Nothing yet proves')
    expect(text).not.toContain('Queued a message')
  })

  test('宿主报 idle：用 queue 排回同一条 idle 会话，回执说 Queued / idle，不说 Steered，不建议另开会话', async () => {
    const { tools, calls } = load({ agentStatus: 'idle' })
    const text = await (tools.get('session_message') as Spec).execute({ sessionId: 'sess-live', message: '把上一轮没做完的接着做完' })
    expect(calls.create).toHaveLength(0)
    expect(calls.prompt).toHaveLength(1)
    expect(calls.prompt[0]).toMatchObject({ sessionId: 'sess-live', mode: 'queue', content: [{ type: 'text', text: '把上一轮没做完的接着做完' }] })
    expect(text).toContain('Queued a message into idle Session sess-live')
    expect(text).toContain('reports this Session as idle')
    expect(text).toContain('queued back into the same Session (mode "queue") for its next turn')
    expect(text).toContain('The same Session is reused; its history was not replayed')
    expect(text).not.toContain('Steered')
    expect(text).not.toContain('mode "steer"')
    expect(text).not.toContain('new Session')
    expect(text).not.toContain('instead')
  })

  test('宿主没报状态：用 steer 照投，回执只说状态未知、不冒充 running/idle，不建议另开会话', async () => {
    const { tools, calls } = load()
    const text = await (tools.get('session_message') as Spec).execute({ sessionId: 'sess-live', message: '别把契约文件漏掉' })
    expect(calls.create).toHaveLength(0)
    expect(calls.prompt).toHaveLength(1)
    expect(calls.prompt[0]).toMatchObject({ sessionId: 'sess-live', mode: 'steer', content: [{ type: 'text', text: '别把契约文件漏掉' }] })
    expect(text).toContain('Sent a message into Session sess-live with mode "steer"; the harness did not report whether this Session is running or idle.')
    expect(text).toContain('whether its turn is still running or already idle is unknown')
    expect(text).toContain('The message was sent with mode "steer", the path used when a turn is running.')
    expect(text).toContain('The host accepted it, but that does not prove which turn reads it or that it has been read.')
    expect(text).not.toContain('Steered')
    expect(text).not.toContain('Queued a message')
    expect(text).not.toContain('reports this Session as')
    expect(text).not.toContain('still in flight')
    expect(text).not.toContain('new Session')
    expect(text).not.toContain('instead')
  })

  test('参数齐全且必填项正确', () => {
    const { tools } = load()
    const spec = tools.get('session_message') as Spec
    expect(Object.keys(spec.parameters).sort()).toEqual(['message', 'sessionId'])
    expect(spec.parameters.sessionId.required).toBe(true)
    expect(spec.parameters.message.required).toBe(true)
  })

  test('缺 sessionId / 缺 message → 可读错误且一条都没投', async () => {
    const { tools, calls } = load()
    const spec = tools.get('session_message') as Spec
    expect(await spec.execute({ message: 'x' })).toContain('a sessionId is required')
    expect(await spec.execute({ sessionId: 'sess-1' })).toContain('a message is required')
    expect(calls.prompt).toHaveLength(0)
  })

  test('宿主认不出的会话 id → 拒绝，且一条都没投', async () => {
    const tools = new Map<string, Spec>()
    const calls: Calls = { create: [], prompt: [], rename: [], archive: [], page: [], approval: [] }
    const ctx = {
      tools: { register: (tool: Spec) => { tools.set(tool.name, tool) } },
      sessionController: {
        async prompt(o: Record<string, unknown>) { calls.prompt.push(o); return true },
        async resolveAgent() { return { error: { message: 'no such session' } } },
      },
    }
    apply(ctx as never)
    const spec = tools.get('session_message') as Spec
    const text = await spec.execute({ sessionId: 'ghost', message: 'hi' })
    expect(text).toContain('Could not send into the Session')
    expect(text).toContain('no Session "ghost"')
    expect(calls.prompt).toHaveLength(0)
  })

  test('宿主投递抛错 → 如实报错', async () => {
    const tools = new Map<string, Spec>()
    const ctx = {
      tools: { register: (tool: Spec) => { tools.set(tool.name, tool) } },
      sessionController: {
        async prompt() { throw new Error('agent gone') },
        async resolveAgent(id: string) { return { agent: { session: { id, seq: 1 } } } },
      },
    }
    apply(ctx as never)
    const spec = tools.get('session_message') as Spec
    const text = await spec.execute({ sessionId: 'sess-1', message: 'hi' })
    expect(text).toContain('Could not send into the Session')
    expect(text).toContain('agent gone')
  })

  test('宿主回 false（拒收）→ 如实报错，不说投好了', async () => {
    const tools = new Map<string, Spec>()
    const ctx = {
      tools: { register: (tool: Spec) => { tools.set(tool.name, tool) } },
      sessionController: {
        async prompt() { return false },
        async resolveAgent(id: string) { return { agent: { session: { id, seq: 1 } } } },
      },
    }
    apply(ctx as never)
    const spec = tools.get('session_message') as Spec
    const text = await spec.execute({ sessionId: 'sess-1', message: 'hi' })
    expect(text).toContain('Could not send into the Session')
    expect(text).toContain('refused')
  })

  test('宿主没有 prompt 能力 → 说明缺什么，不为凑数假装成功', async () => {
    const tools = new Map<string, Spec>()
    const ctx = {
      tools: { register: (tool: Spec) => { tools.set(tool.name, tool) } },
      sessionController: { async resolveAgent() { return { agent: { session: {} } } } },
    }
    apply(ctx as never)
    const spec = tools.get('session_message') as Spec
    const text = await spec.execute({ sessionId: 'sess-1', message: 'hi' })
    expect(text).toContain('Could not send into the Session')
    expect(text).toContain('sessionController.prompt')
  })
})

describe('派送 → 读回（构建产物）', () => {
  test('派送后按 ID 读回：状态、消息、位置都拿得到', async () => {
    const dir = await mkdtemp(join(TMP_ROOT, 'dsc-read-'))
    try {
      const { tools, calls } = load({ workspaces: [{ id: 'ws-read', title: '读回工作区', path: dir }] })
      const dispatchText = await (tools.get('create_session') as Spec).execute({ title: '读回一单', prompt: '把结论写出来', folder: dir })
      expect(dispatchText).toContain('sess-9')

      const read = await (tools.get('read_session_transcript') as Spec).execute({ sessionId: 'sess-9' })
      expect(read).toContain('sess-9')
      expect(read).toContain('"读回一单"')
      expect(read).toContain('still working (turn 2 has not ended, read from the Session\'s own events)')
      expect(read).toContain('改完了，结论是 A。')
      expect(read).toContain(`place: workspace 读回工作区 (mapped from folder ${dir})`)
      expect(calls.page[0]).toMatchObject({ address: { kind: 'session', sessionId: 'sess-9' }, throughSeq: 41, maxMessages: 40 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('不给 ID → 明确拒绝，绝不去猜台账里最近那一单', async () => {
    const { tools } = load()
    await (tools.get('create_session') as Spec).execute({ title: '最近一单', prompt: 'p', workspace: 'ws-1' })
    const read = await (tools.get('read_session_transcript') as Spec).execute({})
    expect(read).toContain('give a session id')
    expect(read).toContain('required')
  })

  test('宿主直给状态时，读回写明这个状态来自宿主', async () => {
    const { tools } = load({ agentStatus: 'running' })
    await (tools.get('create_session') as Spec).execute({ title: '宿主状态一单', prompt: 'p', workspace: 'ws-1' })
    const read = await (tools.get('read_session_transcript') as Spec).execute({ sessionId: 'sess-9' })
    expect(read).toContain('the harness reports this Session as running')
    expect(read).not.toContain('read from the Session\'s own events')
  })

  test('台账一览：列出派送过的会话与此刻状态', async () => {
    const { tools } = load()
    await (tools.get('create_session') as Spec).execute({ title: '台账一单', prompt: 'p', workspace: 'ws-1' })
    const listed = await (tools.get('list_dispatched_sessions') as Spec).execute({})
    expect(listed).toContain('Dispatched Sessions, newest first')
    expect(listed).toContain('sess-9')
    expect(listed).toContain('still working')
  })

  test('台账一览默认只列本调用方派的单子；all: true 才列全量', async () => {
    const dir = await mkdtemp(join(TMP_ROOT, 'dsc-list-'))
    const ledger = join(dir, 'ledger.jsonl')
    process.env.DSH_WORKSESSION_CREATE_LEDGER = ledger
    try {
      // 直接铺台账：假宿主每次 create_session 都返回同一个 sess-9，两单会按 sessionId 合并成一条，
      // 测不到「两个派活人各有一单」这个形状。
      const at = Date.parse('2026-11-05T20:00:00+08:00')
      await writeFile(ledger, [
        { sessionId: 'sess-mine', title: '我的单', placement: 'workspace 投标', dispatchedAt: at, promptHead: 'p', dispatcherSessionId: 'session-bot-1' },
        { sessionId: 'sess-other', title: '别人的单', placement: 'workspace 投标', dispatchedAt: at + 1_000, promptHead: 'p', dispatcherSessionId: 'session-bot-2' },
      ].map(record => `${JSON.stringify(record)}\n`).join(''), 'utf8')
      const { tools } = load()
      const mine = await (tools.get('list_dispatched_sessions') as Spec).execute({})
      expect(mine).toContain('我的单')
      expect(mine).not.toContain('别人的单')
      const every = await (tools.get('list_dispatched_sessions') as Spec).execute({ all: true })
      expect(every).toContain('我的单')
      expect(every).toContain('别人的单')
      const stranger = await (tools.get('list_dispatched_sessions') as Spec).execute({}, { agent: { session: { id: 'session-bot-3' } } })
      expect(stranger).toContain('No Session has been dispatched by this Session yet')
      expect(stranger).not.toContain('我的单')
    } finally {
      process.env.DSH_WORKSESSION_CREATE_LEDGER = AMBIENT_LEDGER
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('宿主没有读历史的能力 → 读回工具给出可读说明，列表工具说明缺什么', async () => {
    const { tools } = load({ noPage: true })
    await (tools.get('create_session') as Spec).execute({ title: 't', prompt: 'p', workspace: 'ws-1' })
    const read = await (tools.get('read_session_transcript') as Spec).execute({ sessionId: 'sess-9' })
    expect(read).toContain('Could not read the Session')
    expect(read).toContain('sessionController.events')
    const listed = await (tools.get('list_dispatched_sessions') as Spec).execute({})
    expect(listed).toContain('cannot read them back')
    expect(listed).toContain('sessionController.events')
  })

  test('台账为空且不给 ID → 明确说没有可读的会话，不去猜一个', async () => {
    const empty = join(TMP_ROOT, 'empty-ledger.jsonl')
    await rm(empty, { force: true })
    process.env.DSH_WORKSESSION_CREATE_LEDGER = empty
    try {
      const { tools } = load()
      const read = await (tools.get('read_session_transcript') as Spec).execute({})
      expect(read).toContain('give a session id')
      const listed = await (tools.get('list_dispatched_sessions') as Spec).execute({})
      expect(listed).toContain('No Session has been dispatched')
    } finally {
      process.env.DSH_WORKSESSION_CREATE_LEDGER = AMBIENT_LEDGER
    }
  })

  test('台账读不出来（路径其实是个目录）→ 如实报原因，不说「还没派送过」', async () => {
    const asDir = await mkdtemp(join(TMP_ROOT, 'ledger-dir-'))
    process.env.DSH_WORKSESSION_CREATE_LEDGER = asDir
    try {
      const { tools } = load()
      const listed = await (tools.get('list_dispatched_sessions') as Spec).execute({})
      expect(listed).toContain('Could not read the dispatch ledger')
      expect(listed).toContain('could not be read')
      expect(listed).not.toContain('No Session has been dispatched')
      const read = await (tools.get('read_session_transcript') as Spec).execute({ sessionId: 'sess-9' })
      expect(read).toContain('the dispatch ledger could not be used')
      expect(read).toContain('could not be read')
      expect(read).not.toContain('give a session id')
    } finally {
      process.env.DSH_WORKSESSION_CREATE_LEDGER = AMBIENT_LEDGER
      await rm(asDir, { recursive: true, force: true })
    }
  })
})
