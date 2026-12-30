// 宿主半边：注册四个工具 —— create_session（派送）、session_message（续投）、
// read_session_transcript（按 ID 读回）、list_dispatched_sessions（看派送台账与各条此刻的状态）。
// inject 只声明 tools：其余平台服务走 ctx.get() 宽容路径（core.resolveServices）。
// 理由见 docs/chief-session-create-capability-20261026.md §三.8——硬 inject 会在宿主缺服务时
// 让整棵插件树加载失败，preflight 那句可读报错就永远不会被执行。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { installAutoResume } from './autoresume'
import { installToolGuards } from './guards'
import { installPanel } from './panel'
import { installTurnReminder } from './turn-reminder'
import {
  SessionCreateError,
  createSessionIn,
  dispatcherSessionOf,
  installDispatchNotify,
  listDispatchedIn,
  messageSessionIn,
  preflight,
  preflightMessage,
  preflightOptions,
  preflightRead,
  readSessionIn,
  resolveServices,
  stamp,
  type CreateArgs,
  type HostCtx,
  type MessageArgs,
  type MessageResult,
  type ReadArgs,
  type Transcript,
} from './core'
import { fallbackPresetPrompt, loadPresetPrompt } from './preset-prompt'

// 卡3：适配层从包根取用身份服务名与接口类型。仅 re-export 现有实现，不改任何业务逻辑。
export { WORKSESSION_IDENTITY_SERVICE } from './core'
export type { WorksessionIdentity, ReceiptTarget, DispatchRecord } from './core'

export const name = 'dsh-worksession-create'
export const inject = ['tools']

const output = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
}

const CREATE_DESCRIPTION_BASE = [
  'Start a new Session in a DSH workspace or an existing working folder you name, and deliver one prompt into it.',
  'Give exactly one of `workspace` (a workspace id, or its exact folder path) or `folder` (an existing folder).',
  'When `launch-options.json` sets `allowVariableWorkspace=false` (default), explicit `workspace`/`folder` is refused and the Session uses only the configured default location; when `true`, explicit locations are allowed but a `folder` is resolved to the registered DSH workspace that contains it (longest path-prefix match, case-insensitive, path-boundary safe) and the Session is attached to that workspace (never ungrouped). If the folder is outside every registered workspace, the call fails.',
  'Configured `folder`/`workDir` defaults follow the same rule whenever used as the Session location: they must map to an owning registered workspace (no ungrouped Session). Configured `workspace` keeps its original meaning (id or exact path).',
  '`preset` is normally omitted: the Session follows `launch-options.json`\'s `preset` (do not pass it to override the user\'s configured preset unless the user explicitly asks). With `preset` omitted: the configured preset is checked against the host first (an unknown or broken name is refused and no Session is made); a valid concrete configured preset other than `standard`/`default` is forced to `standard` by the plugin guard when the target model or dispatcher resolves to the `agy` provider (no need to pass it); when the configured preset is `auto`, `options.preset` stays empty and the guard does not run, so the Session takes the host\'s current default preset — if that default is not `standard` and the target would be `agy`, pass `standard` explicitly or set a concrete configured preset first. A non-empty explicit `preset` overrides the config and becomes the guard input: `default` lands directly on `standard`; any other name is checked against the host first (an unknown or broken name is refused and no Session is made), and a valid concrete name other than `standard`/`default` is forced to `standard` on an `agy` target; an explicit `auto` is looked up as a preset name (usually `preset-unknown`); an empty string counts as omitted.',
  'When `model` is omitted and `launch-options.json` has no non-empty `model`, the Session follows the host\'s global default model (selected in the DSH GUI). Pin a specific model only by giving `model` as `provider/model`; if pinning an explicit model fails, the Session still starts and `modelNote` reports the mismatch. A config file may also supply these launch options; see `launch-options.json`.',
  'The session id is written to a dispatch ledger, so its result can be collected later with read_session_transcript.',
  '`permission` is also normally omitted. A non-empty `permission` argument wins; otherwise a non-default `permission` in `launch-options.json` is used. When the argument is omitted and the config keeps the built-in default, the plugin requests `danger-full-access` if the host has `commands.execute`; when the host lacks it, no preset is set and the Session runs at the host default, reported in `permissionNote`. A non-empty `permission` argument (even `danger-full-access`) or a non-default config value fails with `host-missing` when the host lacks `commands.execute`. `read-only`, `workspace-write`, and `auto` have their approval policy pinned to `never` after creation and before the prompt; `auto` still has the host auto-review every tool call and requires the approval service. Other modes leave the approval policy alone. The result and ledger record the requested name; the Session record kept by the host is the authority on what actually took effect.',
  'Receipts for this dispatch go to the dispatching Session by default, or to `return_to` when given. `return_to` accepts an explicit `session-…` id; when the optional DSBot identity row (`dsh-worksession-create/dsbot`) is mounted and readable, it also accepts the Bot\'s id, name, role, alias, or current Session id. `return_to` also becomes the ledger\'s `dispatcherSessionId` and the target Session consulted for the effort fallback and the agy-provider check. Both completion receipts and abnormal-ending receipts go to that target.',
  'Use it to open a work line in a project. The Session belongs to the user, not to the calling Session.',
  'When a turn ends normally, the plugin sends that Session\'s last assistant reply back to the receipt target once the Session is quiet (120 seconds with no new turn, status idle, its own child dispatches (the Sessions it dispatched and any native `subagent` descendants, nested ones included) stopped, and the transcript not already read); no terminal mark is required in the reply. The receipt body is the part of the last assistant reply before its first standalone `[DISPATCH DETAILS]` line (a line whose trimmed text is exactly that marker; the plugin appends this format requirement to every dispatch prompt, so write the conclusion and the next actions before the marker and put process details after it — content after the marker stays in the transcript, readable with read_session_transcript). Without such a line, or when nothing non-empty precedes it, the whole reply is sent verbatim. Either way the body is capped at 12000 chars; if the reply could not be read or was empty, a short mechanical note naming the Session id is sent instead. A turn the host ends abnormally (aborted, interrupted, error, blocked, max-tokens) gets an end-of-turn receipt naming that reason immediately, without waiting for quiet, and ignores the marker. Either way the receipt is written to disk before it is delivered and retried from there, so a restart or a crash no longer loses it. A new turn supersedes any pending receipt from an earlier turn.',
  'After dispatching, end your turn and wait for the receipt instead of polling read_session_transcript or list_dispatched_sessions in the same turn.',
  'A receipt only means the Session stopped, not that the work passed review; read its reply and evidence, resume the same Session with session_message instead of opening a new one, and prefer file paths over pasting long bodies in prompts and receipts.',
].join(' ')

function createDescription(presetPrompt: string): string {
  return [CREATE_DESCRIPTION_BASE, presetPrompt].join('\n')
}

const MESSAGE_DESCRIPTION = [
  'Send one more message into a Session that already exists, by its session id. No new Session is created.',
  'This is how a dispatch that is already running gets corrected or added to, and how an idle Session is resumed in place without replaying its whole history into a new one.',
  'A running Session gets the message spliced into the turn that is in flight (mode "steer"): the host delivers it at once, so the Session reads it on its next step instead of waiting for the turn to end.',
  'An idle Session (its turn has finished) always gets the message queued into the same Session (mode "queue"), whether or not the dispatch ledger still lists it in flight; the receipt mechanism never decides whether this Session may be continued.',
  'The result states the delivery mode actually used and the state the harness reported (running, idle, or unreported); only a running Session is reported as steered.',
  'After sending, end your turn: when the target Session finishes, its terminal receipt arrives by itself, so there is no need to read the transcript just to confirm this message was received.',
  'A session id this harness does not know is refused and nothing is sent; the call reports what it actually did.',
  'Only read the transcript when you need the content or the user explicitly asks for it.',
].join(' ')

const READ_DESCRIPTION = [
  'Read back what a Session has said and where it stands, by session id: its latest messages (oldest first) and whether its current turn has already ended.',
  'This is how a dispatched Session\'s result is collected without opening it by hand: pass the id from create_session or from the dispatch ledger.',
  '`last` sets how many messages to bring back (1..200, default 40); older ones remain readable with a bigger value.',
  '`full: true` only bypasses the in-flight read throttle; it does not change how many messages are returned or the truncation. Use a larger `last` (1..200) when you need more content.',
].join(' ')

const LIST_DESCRIPTION = [
  'List the Sessions this plugin dispatched, newest first, with each one\'s state right now: still working, its last turn finished, or a read error.',
  'By default only the dispatches made by the calling Session are listed; pass `all: true` to see every dispatch in the ledger.',
  'Use it to see which dispatches are ready to collect; read_session_transcript then gives the content.',
  '`full: true` only bypasses the in-flight list throttle; it does not change what the list returns. Use `limit` (1..20) or `all: true` when you need to see more.',
].join(' ')

function statusLine(transcript: Transcript): string {
  // 说清这个状态是宿主直给的，还是从会话自己的事件推出来的 —— 推断不许冒充宿主结论。
  const how = transcript.statusFrom === 'host' ? 'the harness reports this Session as' : ''
  if (transcript.statusFrom === 'host') {
    return transcript.status === 'running'
      ? `still working (${how} running)`
      : `finished (${how} idle)`
  }
  if (transcript.status === 'running') return `still working (turn ${transcript.turn} has not ended, read from the Session's own events)`
  if (transcript.status === 'idle') return `finished (turn ${transcript.turn} ended, read from the Session's own events)`
  return 'the prompt has not started a turn yet'
}

function formatTranscript(transcript: Transcript): string {
  const head = [
    `Session ${transcript.sessionId}${transcript.title === undefined ? '' : ` · "${transcript.title}"`} — ${statusLine(transcript)}`,
    transcript.placement === undefined
      ? ''
      : `place: ${transcript.placement}${transcript.dispatchedAt === undefined ? '' : ` · dispatched ${stamp(transcript.dispatchedAt)}`}`,
    `head seq ${transcript.headSeq}${transcript.newEvents === undefined ? '' : ` (${transcript.newEvents} new event(s) since the last read)`}`,
  ].filter(line => line !== '')

  const body = transcript.messages.map(message => `[${message.role} · ${stamp(message.time)}] ${message.text}`)
  const tail: string[] = []
  if (body.length === 0) tail.push('(no user or assistant message in the range that was read)')
  if (transcript.hasMore) tail.push('(older events exist; call again with a bigger `last` to see more)')
  if (transcript.ledgerError !== undefined) tail.push(`(the dispatch ledger could not be used: ${transcript.ledgerError})`)
  return [...head, ...(body.length === 0 ? [] : body), ...tail].join('\n')
}

// 补话的回执：按实际投递模式与宿主报告的状态如实说——running 才说 steered；idle 说排回同一条 idle 会话；
// 宿主没报状态只说状态未知、用了 steer，不冒充 idle，也不建议另开会话。随后提示结束回合等回执，不引导去读转录确认投递。
function formatMessage(result: MessageResult): string {
  const target = `Session ${result.sessionId}${result.title === undefined ? '' : ` · "${result.title}"`}`
  const place = result.placement === undefined ? '' : `place: ${result.placement}`
  const head = result.mode === 'queue'
    ? `Queued a message into idle ${target}.`
    : result.targetState === 'running'
      ? `Steered a message into ${target}.`
      : `Sent a message into ${target} with mode "steer"; the harness did not report whether this Session is running or idle.`
  const state = result.mode === 'queue'
    ? 'The harness reports this Session as idle, so the message was queued back into the same Session (mode "queue") for its next turn. The same Session is reused; its history was not replayed.'
    : result.targetState === 'running'
      ? 'The harness reports this Session as still running, so this goes into the turn that is in flight. The host spliced it into the turn that is running (mode "steer"): the Session reads it on its next step, without waiting for that turn to finish.'
      : 'The harness did not report this Session\'s state, so whether its turn is still running or already idle is unknown. The message was sent with mode "steer", the path used when a turn is running. The host accepted it, but that does not prove which turn reads it or that it has been read.'
  const ledger = result.ledgerError === undefined
    ? ''
    : `(the dispatch ledger could not be read, so this Session was not matched to a dispatch: ${result.ledgerError})`
  return [
    head,
    ...(place === '' ? [] : [place]),
    state,
    'Now end your turn; the terminal receipt will arrive by itself when the Session finishes, and there is no need to read the transcript to confirm delivery.',
    ...(ledger === '' ? [] : [ledger]),
  ].join('\n')
}

// 把宿主当前可用的档拼进工具描述；读不到就保留注册时的通用文案，不抛、不重试风暴。
async function refreshCreateDescription(
  tool: { description?: string },
  ctx: HostCtx,
  state: { enriched: boolean },
): Promise<void> {
  if (state.enriched) return
  try {
    const { prompt, source } = await loadPresetPrompt(resolveServices(ctx))
    if (source !== 'host') return
    tool.description = createDescription(prompt)
    state.enriched = true
  } catch {
    /* 回退到注册时的通用文案；不让后台刷新影响加载 */
  }
}

export function apply(ctx: HostCtx): void {
  // 通用防呆：任何派过工作会话的调用方会话都受保护（只看本插件台账，不读外部身份文件）。
  installToolGuards(ctx)
  // DSBot 身份解析由同包独立行 `dsh-worksession-create/dsbot` 挂载，可在插件页单独开关；
  // 核心只惰性 `ctx.get('worksession-identity')`，不主动挂载。

  // 启动日志只报「加载那一刻看到了什么」——纯诊断信息。
  // 工具执行路径**不**复用这里的结果：本插件只 inject `tools`，宿主不会为另外几个服务等待就绪
  // （prime-memory dist/index.js:92 注释：声明式注入只会等已声明的服务就绪，不改装配顺序），
  // 所以在 apply() 时把服务拍成快照会引入「加载早于服务就绪 → 永远 host-missing」的失败模式，
  // 而那要用户重启一次才能暴露。执行时现解析。
  const services = resolveServices(ctx)
  const seen = preflight(services)
  const seenRead = preflightRead(services)
  const seenMessage = preflightMessage(services)
  const seenOptions = preflightOptions(services)
  console.log(
    seen.length === 0
      ? '[dsh-worksession-create] loaded; the host services create_session needs were all present at load.'
      : `[dsh-worksession-create] loaded; at load MISSING: ${seen.join(', ')} (the tool re-checks on every call)`,
  )
  console.log(
    seenRead.length === 0
      ? '[dsh-worksession-create] loaded; the host services the read-back tools need were all present at load.'
      : `[dsh-worksession-create] loaded; at load MISSING for read-back: ${seenRead.join(', ')} (the tools re-check on every call)`,
  )
  // 补话只需要 resolveAgent + prompt：单独报，不混进上面两条。
  console.log(
    seenMessage.length === 0
      ? '[dsh-worksession-create] loaded; the host services session_message needs were all present at load.'
      : `[dsh-worksession-create] loaded; at load MISSING for session_message: ${seenMessage.join(', ')} (the tool re-checks on every call)`,
  )
  // 选项是可选能力：缺了只影响带 preset/permission 的派活，不影响其余调用 —— 单独报，不混进上面两条。
  console.log(
    seenOptions.length === 0
      ? '[dsh-worksession-create] loaded; the host services the session options need were all present at load.'
      : `[dsh-worksession-create] loaded; at load MISSING for session options: ${seenOptions.join(', ')} (create_session re-checks on every call)`,
  )

  // 注册是一次性的、必须在加载时完成，所以这一处用当下的解析结果（tools 已在 inject 里，
  // 宿主保证它就绪；仍走 resolveServices 以保留 ctx.get 回退路径）。
  const register = services.tools?.register?.bind(services.tools)

  const presetState = { enriched: false }
  const createTool = defineTool({
      name: 'create_session',
      description: createDescription(fallbackPresetPrompt()),
      parameters: {
        title: { type: 'string', required: true, description: 'Name of the new Session, as it shows in the user\'s session list.' },
        prompt: { type: 'string', required: true, description: 'The message delivered into the new Session.' },
        workspace: { type: 'string', description: 'A DSH workspace: its id, or its exact folder path. Give this or `folder`, not both. Refused when launch-options.json allowVariableWorkspace=false (default).' },
        folder: { type: 'string', description: 'An existing folder path. When allowVariableWorkspace=true, it is mapped to the registered DSH workspace that contains it (longest path-prefix match) and the Session is attached to that workspace (never ungrouped); if outside every registered workspace the call fails. Refused when allowVariableWorkspace=false (default). Give this or `workspace`, not both.' },
        preset: { type: 'string', description: 'Agent preset for the new Session, fixed when it is created. Omit it (the default) and `launch-options.json` decides. Do not pass `preset` to override the user\'s configured preset unless the user explicitly asks. With `preset` omitted: the configured preset is checked against the host first (an unknown or broken name is refused and no Session is made); a valid concrete configured preset other than `standard`/`default` is forced to `standard` by the plugin guard when the target model or dispatcher resolves to the `agy` provider; when the configured preset is `auto`, `options.preset` stays empty and the guard does not run, so the Session takes the host\'s current default preset (falling back to `standard` when the host reports none) — if that default is not `standard` and the target would be `agy`, pass `standard` explicitly or set a concrete configured preset first. A non-empty explicit `preset` overrides the config and becomes the guard input: `default` lands directly on `standard`; any other name (`standard`, `minimal`, `ptc`, or one this deployment declares) is checked against the host first, is refused with the list of names it has when unknown or broken, and a valid concrete name other than `standard`/`default` is forced to `standard` on an `agy` target; an explicit `auto` is also looked up as a preset name (there is usually no preset named `auto`) — it does not mean the host default; an empty string counts as omitted. `auto` is only the built-in initial value of `launch-options.json`, where it means using the host\'s current default preset. The result carries `presetNote`: one line stating which preset it landed on and why.' },
        requires: { type: 'array', items: { type: 'string' }, description: 'Capabilities this card needs from the preset\'s declared plugins, checked before any Session is created. Three entry forms: a capability label (files / edit / write / search / bash / subagent / workflow / skill / document / cordis / plugins / web / todo / jobs / schedule / present / ask / plan), a package name (`@scope/pkg`, any declared module of that package counts), or a tool name (`read`, `bash`, `cordis_inspect`, `mcp__context7__query-docs`). Missing one entry fails the whole dispatch: no Session is made. MCP tools are mounted at the profile level, not by any preset, so an `mcp__*` entry always fails.' },
        permission: { type: 'string', description: 'Permission mode for the new Session, set with the host\'s own `/permission` command before the prompt. Common values are `read-only`, `workspace-write`, `danger-full-access`, and `auto`; names are judged by the host, the plugin applies the value exactly as given and never rewrites it, and an unknown name is refused by the host, which lists the valid ones. Precedence: a non-empty `permission` argument > a non-empty non-default `permission` in `launch-options.json` > built-in default `danger-full-access`. When the argument is omitted and the config keeps the built-in default, the plugin requests `danger-full-access` if the host has `commands.execute`; when the host lacks it, no preset is set and the Session runs at the host default, reported in `permissionNote`. A non-empty `permission` argument (even `danger-full-access`) or a non-default config value fails with `host-missing` and no Session is made when the host lacks `commands.execute`. `read-only`, `workspace-write`, and `auto` have the approval policy pinned to `never` right after creation and before the prompt, so an approval or auto-reviewer denial is final instead of stalling on a prompt nobody answers; `read-only` and `workspace-write` also need the host Session to accept appended events (`session.append`) for that write. `auto` still has the host auto-review every tool call and additionally requires the host approval service; if the host permission list is readable and contains no `auto`, `auto` fails with `host-missing` and no Session is made (if the list is unreadable, the host `/permission` command decides). Other modes leave the approval policy unchanged. If the mode cannot be applied or the policy cannot be pinned, the Session is archived and the dispatch fails. The result and ledger record the requested name; the host Session record is the authority on what actually took effect.' },
        model: { type: 'string', description: 'Model for the new Session, written `provider/model`. Omit it and the Session follows the host\'s global default model (selected in the DSH GUI), unless `launch-options.json` has a non-empty `model`. A string without one slash, or with an empty side, is refused and no Session is made.' },
        effort: { type: 'string', description: 'Reasoning effort for the new Session. It takes effect only when a model is pinned (a non-empty `model` argument or config `model`); without a pinned model it is ignored. Omit it and, when the model is pinned, the dispatching Session\'s own effort is passed through, unless `launch-options.json` has a non-empty `effort`.' },
        team_mode: { type: 'boolean', description: 'true = enable the host\'s agent-team mode for the new Session right after it is created, before the prompt. When omitted, `launch-options.json` decides; `false` unless that config sets `team_mode` true. Fails closed: if the host has no such capability or enabling it fails, the Session is archived and the dispatch fails, with a failed ledger row attempted.' },

        return_to: { type: 'string', description: 'Receipt target for this dispatch. A non-empty value accepts an explicit `session-…` id. When the optional DSBot identity row (`dsh-worksession-create/dsbot`) is mounted and DSBot state is readable, it also accepts the Bot\'s id, name, role, alias, or current Session id (case-insensitive): a matching Bot with a current Session resolves to that Session; a matching Bot with no current Session falls back to the Bot\'s id (usually not a valid Session, so receipts may end as abandoned `dispatcher-gone`); an unknown target that is not a `session-…` id fails with `unknown-return-target` and no Session is made. When omitted or blank, receipts go to the dispatching Session. `return_to` also sets the ledger\'s `dispatcherSessionId` and is the target Session consulted for the effort fallback and the agy-provider check; when the target belongs to a Bot, the ledger also records an opaque `dispatcherRef` and receipts prefer that Bot\'s current Session. Both completion receipts and abnormal-ending receipts go to this target.' },
      },
      output,
      async execute(args: CreateArgs, exec?: unknown) {
        if (!presetState.enriched) void refreshCreateDescription(createTool, ctx, presetState)
        try {
          // 派活人的会话 id 从工具执行上下文取（宿主的形状是 exec.agent.session.id），
          // 记进台账：派出去的会话安静下来后，回执按这个地址投回去（core.installDispatchNotify）。
          const result = await createSessionIn(resolveServices(ctx), args, { dispatcherSessionId: dispatcherSessionOf(exec) })
          const renameNote = result.renamed ? '' : ' (the host would not rename it, so it keeps its default title)'
          const ledgerNote = result.ledgerError === undefined
            ? `Recorded in the dispatch ledger (${result.ledgerPath}); read_session_transcript collects its result later.`
            : `WARNING: the Session is running, but recording it in the dispatch ledger failed (${result.ledgerError}) — keep this session id by hand.`
          const options = [
            result.preset === undefined ? '' : `preset ${result.preset}`,
            result.permission === undefined ? '' : `permission ${result.permission}`,
            result.model === undefined ? '' : `model ${result.model}`,
            result.effort === undefined ? '' : `effort ${result.effort}`,
            result.team_mode === true ? 'team mode on' : '',
          ].filter(part => part !== '')
          const returnToNote = result.returnTo === undefined
            ? ''
            : `- receipt target: "${result.returnTo}"${result.returnToSessionId ? ` (session ${result.returnToSessionId})` : ''}`
          const permissionNote = result.permissionNote === undefined ? '' : `NOTE: ${result.permissionNote}`
          const modelNote = result.modelNote === undefined ? '' : `NOTE: ${result.modelNote}`
          // 选档依据必须回传：auto/default 下「落在哪档」不是调用方写的那样，得有一句话说清是谁定的。
          const presetNote = result.presetNote === undefined ? '' : `- ${result.presetNote}`

          return [
            `Started a new Session in ${result.placement}.`,
            `- title: ${result.title}${renameNote}`,
            `- session id: ${result.sessionId}`,
            ...(options.length === 0 ? [] : [`- options: ${options.join(' · ')} (permission is what was requested; the Session itself is the record)`]),
            ...(permissionNote === '' ? [] : [permissionNote]),
            ...(modelNote === '' ? [] : [modelNote]),
            ...(presetNote === '' ? [] : [presetNote]),
            ...(returnToNote === '' ? [] : [returnToNote]),
            'The prompt is queued in the Session.',
            ledgerNote,
          ].join('\n')
        } catch (error) {
          if (error instanceof SessionCreateError) return `Could not start the Session: ${error.message}`
          const reason = error instanceof Error ? error.message : String(error)
          return `Could not start the Session: ${reason}`
        }
      },
  })
  register?.(createTool)

  register?.(
    defineTool({
      name: 'read_session_transcript',
      description: READ_DESCRIPTION,
      parameters: {
        sessionId: { type: 'string', required: true, description: 'The Session to read: the id create_session returned, or one listed by list_dispatched_sessions. It cannot be omitted — a dispatch can never be guessed.' },
        last: { type: 'number', description: 'How many of the newest messages to bring back (1..200; default 40).' },
        full: { type: 'boolean', description: '`full: true` only bypasses the in-flight read throttle; it does not change how many messages are returned or the truncation. Use a larger `last` (1..200) when you need more content.' },
      },
      output,
      async execute(args: ReadArgs) {
        try {
          return formatTranscript(await readSessionIn(resolveServices(ctx), args))
        } catch (error) {
          if (error instanceof SessionCreateError) return `Could not read the Session: ${error.message}`
          const reason = error instanceof Error ? error.message : String(error)
          return `Could not read the Session: ${reason}`
        }
      },
    }),
  )

  register?.(
    defineTool({
      name: 'list_dispatched_sessions',
      description: LIST_DESCRIPTION,
      parameters: {
        limit: { type: 'number', description: 'How many of the newest dispatches to show (1..20; default 5).' },
        all: { type: 'boolean', description: 'List every dispatch in the ledger instead of only the ones made by the calling Session (default false; for auditing).' },
        full: { type: 'boolean', description: '`full: true` only bypasses the in-flight list throttle; it does not change what the list returns. Use `limit` (1..20) or `all: true` when you need to see more.' },
      },
      output,
      async execute(args: { limit?: number; all?: boolean }, exec?: unknown) {
        const live = resolveServices(ctx)
        const missing = preflightRead(live)
        // 台账读不出来时如实带出原因，绝不换一句笼统的话，更不许当成「还没有派送过」。
        let ledger: Awaited<ReturnType<typeof listDispatchedIn>>
        try {
          ledger = await listDispatchedIn(live, args, { exec })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          return `Could not read the dispatch ledger: ${reason}`
        }
        if (ledger.lines.length === 0) {
          // 隔离后「没有」有两种含义，不许混成一句：本调用方没派过，与整份台账都是空的。
          const caller = args.all === true ? undefined : dispatcherSessionOf(exec)
          return caller === undefined
            ? `No Session has been dispatched from this plugin yet (ledger: ${ledger.ledgerPath}).`
            : `No Session has been dispatched by this Session yet (ledger: ${ledger.ledgerPath}; pass all: true to see every dispatch).`
        }
        const header = missing.length === 0
          ? `Dispatched Sessions, newest first (ledger: ${ledger.ledgerPath})`
          : `Dispatched Sessions, newest first (ledger: ${ledger.ledgerPath}; this harness cannot read them back — missing ${missing.join(', ')})`
        const lines = ledger.lines.map((line, index) => {
          const head = `${index + 1}. ${line.record.sessionId} · "${line.record.title}" · ${line.record.placement}`
          const when = `dispatched ${stamp(line.record.dispatchedAt)}`
          if (line.error !== undefined) return `${head}\n   - unreadable: ${line.error} (${when})`
          const state = line.status === 'running'
            ? 'still working'
            : line.status === 'idle'
              ? 'its last turn finished'
              : 'not started'
          const fresh = line.newEvents === undefined ? '' : ` · ${line.newEvents} new event(s) since the last read`
          return `${head}\n   - ${state} · head seq ${line.headSeq}${fresh} · ${when}`
        })
        return [header, ...lines].join('\n')
      },
    }),
  )

  register?.(
    defineTool({
      name: 'session_message',
      description: MESSAGE_DESCRIPTION,
      parameters: {
        sessionId: { type: 'string', required: true, description: 'The Session to send into: an id this harness already knows. No new Session is made; an unknown id is refused.' },
        message: { type: 'string', required: true, description: 'The message to deliver into that Session. If the harness reports the Session as running, it is spliced into the turn in flight (mode "steer") and read on the next step. If the harness reports it as idle, it is queued back into the same Session for its next turn (mode "queue"), without opening another Session or replaying history. If the harness does not report the state, the message is sent with "steer" and the result says the state is unknown.' },
      },
      output,
      async execute(args: MessageArgs) {
        try {
          return formatMessage(await messageSessionIn(resolveServices(ctx), args))
        } catch (error) {
          if (error instanceof SessionCreateError) return `Could not send into the Session: ${error.message}`
          const reason = error instanceof Error ? error.message : String(error)
          return `Could not send into the Session: ${reason}`
        }
      },
    }),
  )

  // 动态选档提示词：注册时放通用文案；随后异步读宿主 agentPresets.list()，把此刻可用档回填进工具描述。
  // apply 仍同步；读不到清单就保留通用文案（通用文案本身不含任何档名判断）。
  void refreshCreateDescription(createTool, ctx, presetState)

  // 回执：监听宿主的会话事件面（turn/start · turn/end），只认台账里本插件派出去的会话。
  // 完成回执：安静满 120 秒、宿主复核为 idle、它自己派的活都停了时，用 controller.prompt(mode:'queue')
  // 把该会话最后一条 assistant 正文原样投给派活人；0.20.0 起不要求也不解析终态标记。
  // 结局回执（0.15.0）：非正常收尾（aborted / interrupted / error / blocked / max-tokens）不等静默窗口，
  // 当场记一条结局账并投一次 —— 宿主直报的 reason 就是结论，不读正文、不判终态标记。
  // 这一处挂在 ctx 上而不是工具里 —— 没人调用工具时也要有东西替我们盯着（用户 2026-10-28 要求）。
  // 设置页面板：档位下拉/默认档写回/launch-options.json 编辑（src/panel.ts，宿主半边自己的能力面）。
  installPanel(ctx)

  installDispatchNotify(ctx)

  // 派单对话单轮运行超时提醒（2026-12-27 用户拍板）：只听 turn/start · turn/end，只盯 Bot 自己的当前会话
  // （可选 DSBot 身份行的 isCurrentBotSession），到点用 controller.prompt(mode:'steer') 插一句提醒；
  // 文案只讲收尾策略：判断/汇报或几步内能收尾的直接做完，做不完写 handoff 交给工作会话。
  // 不 cancel、不自动停、不改权限、不额外调用模型。计时器挂 unref，turn/end 清除，随插件 fiber 卸载清理。
  installTurnReminder(ctx)

  // 宿主启动自检（2026-10-28 用户要求）：延迟几秒读盘上的接手指针，把「刚重启过、先读指针」
  // 投给指针里指定的会话。整段 fail-open、不阻塞宿主启动；细节与判据见 src/autoresume.ts。
  installAutoResume(ctx)
}
