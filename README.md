# dsh-worksession-create

DSH 极简 Super-Agent 实现：插件零 LLM，工具就是能力。给四个会话工具——派发、续投、读回、看台账与送回。智能将从真实工作流里自发涌现。针对 DSBOT 专项优化。

装上它，和你对话的那个普通 DSH 会话就是顶层：它用这组工具把上下文隔离的活交给工作会话，自己决定什么时候自己答、什么时候派出去、怎么拆、要不要追问、怎么验收、最后怎么回你。插件给四个会话工具——`create_session` 派发、`session_message` 续投、`read_session_transcript` 读回、`list_dispatched_sessions` 看台账；工作收尾时由回执机制送回结局：异常收尾立即发结局回执；正常收尾不要求任何终态标记，安静满 120 秒并通过 `idle`、子派单检查（含 `create_session` 派出的工作会话与 `subagent` 工具派出的整棵原生子代理树）后自动回交最后一条助手正文（已读免推；派发提示自动教工作会话按「结论在前 → 单独一行 `[DISPATCH DETAILS]` → 过程在后」写，回执只带标志前的正文，无标志时取整段），读不到或为空时投一条带会话 id 的仅说明回执。针对 DSBot 的多段长对话做了专项优化：派单对话（Bot 自己的当前会话）单轮超过可设置的阈值（默认 5 分钟）时，只通过宿主 steer 插一句提醒。路由、分工与工作习惯由 AI 在真实使用里自己长出来。

能力从真实工作流生长：入口就是 worksession create，先有派发、续投、读回、看台账四个动作，路由、分工与工作习惯由 AI 在真实使用里长出来。限制与失败模式见 [失败边界](#失败边界) 与 [不做什么](#不做什么)；产品原则见 [PRODUCT.md](PRODUCT.md)，版本变化见 [CHANGELOG.md](CHANGELOG.md)，可选通用派单纪律见 [docs/dispatch-discipline.md](docs/dispatch-discipline.md)。

## 最小种子：只补「把活送出去并收回」这一段

DSH 的普通会话本来就会对话、会调工具。这个插件不替它规定顶层该长什么样，只给四个会话工具：派发（`create_session`）、续投（`session_message`）、读回（`read_session_transcript`）、看台账（`list_dispatched_sessions`）。「收下它的结局」由完成回执与异常结局回执自动送回，不是第五个工具；台账、回执与防呆这些机械部分也由插件补上。

- **派发（`create_session`）**：把一单交给指定工作区或文件夹里的新工作会话；新会话上下文隔离，专注自己的任务。
- **续投（`session_message`）**：它还在跑时插一句话；停下后把消息排回同一条会话继续做，不另开、不重灌上下文。
- **读回（`read_session_transcript`）**：按会话 id 读回它说过的话和当前状态。
- **看台账（`list_dispatched_sessions`）**：列出自己派过哪些单与此刻状态。

工作收尾时，回执机制会送回结局：异常收尾立即发结局回执；正常收尾不要求任何终态标记，安静满 120 秒并通过 `idle`、子派单检查（含 `create_session` 派出的工作会话与 `subagent` 工具派出的整棵原生子代理树）后自动回交最后一条助手正文（已读免推；派发提示自动教工作会话按「结论在前 → 单独一行 `[DISPATCH DETAILS]` → 过程在后」写，回执只带标志前的正文，无标志时取整段），读不到或为空时投一条带会话 id 的仅说明回执；回执尽力送达，可能因放弃原因无法补投。受阻或异常时如实报，不假装完成。回执不是工具，不需要调用方再调一次。

对话的那一层自然成为顶层：它决定什么时候自己答、什么时候把活交出去、怎么拆分、是否追问、如何验收与回复。派出去的每个工作会话把结论送回派活者。这里没有插件写死的「路由角色模板」，也不要求 AI 必须只做 Router；结构由 AI 在真实使用里长出来，并受宿主工具与权限边界约束。

插件不预装人格、记忆、日程、规划、审批、工作流或团队角色。这些若有需要，由宿主已有的工具、技能、日程与插件按需组合。`DSBot` 身份解析仍是同包里的可选行，不是产品前提；没有 DSBot 的 DSH 也能完整使用。

派发、续投、回执与单轮超时提醒都直接走宿主自己的会话通道，不经过另一个聊天界面或云端中转。插件不新增模型、不另起独立服务或代理进程；工作会话由宿主会话控制器直接创建，也不做常驻扫描与轮询。DSBot 里的单轮超时提醒只对在跑的 Bot 当前会话挂一次性 `unref` 计时器，不额外调用模型。

五条产品原则（详见 [PRODUCT.md](PRODUCT.md)）：它是 DSH 里的极简个人 Agent；不预装组织，也不规定对话层该做什么；一单一主，有始有终；不许假装成功，无人在场也成立；只提供种子，不叠新层，开销接近零。

## 思想参照与边界

这个插件的位置来自三条公开线索，只借它们的立场，不把别人的完整方案说成自己的功能：

- **DSH 官方《Super-agent 设计探索：迈向更自主的 Agent 系统》**（2026-10-31 发布，[官方 X 文章](https://x.com/DeepSeekHarness/article/2116857257245987236)；[中文公开转载](https://finance.eastmoney.com/a/202610313917654063.html)）讨论个人助手（Personal Agent）与更自主的 Agent 系统，提出连续、高效、主动、持久四项特征，以及 Router 层与 Worker 层的双层架构：Router 层承接人类交互、汇总跨任务信息与决策，只负责人际交互与分派，不亲自执行任务，甚至可以不配 Bash；Worker 层上下文隔离、挂完整执行工具、各自专注任务，不直接对人说话，由 Router 统一回复。文章原话是「这里的『双层』是逻辑上的职责划分，每一层在实现上都不必局限于单个 Session，而是可以有各自的内部结构」。文章还写道：如果通过提示词约束一个 Agent Team 的主会话不亲自执行具体任务，仅负责对外交互并将不同任务分派给各成员独立推进，那么它也可以视为这种双层架构。文章是面向工程实践的架构探索，不是 DSH 现有产品的完整功能说明。
- **Pi 的极简 harness 路线**（[pi.dev](https://pi.dev/)；官方仓库 README：[github.com/earendil-works/pi](https://github.com/earendil-works/pi#readme)）：pi.dev 首页讲 minimal core、extensions/skills/packages 与 Pi Roam/Durable；官方仓库 README 写明它 skips features like sub-agents and plan mode，鼓励使用者与 Agent 用 extensions、skills、prompt templates、packages 自己长出所需能力。本插件走的是同一条「给最小种子，不替它预设复杂架构」的路。
- **DSH 一切皆插件**（[DSH 产品页](https://www.deepseek.com/harness/)）：DSH 产品页介绍它是基于 Cordis 的「一切皆插件」，以可自由组合的插件扩展 Agent 能力，扩展工具、技能与界面。这为 AI 用宿主已有工具与插件自行长出能力提供底座。

本插件实际只落最小种子：四个会话工具，加上派送台账、完成/结局回执、启动自检、防呆与派单对话单轮超时提醒。让普通 DSH 会话作为顶层、由 AI 自己决定何时派活与怎么分工，是本插件选择的最小种子路线，不是文章原话。它**不等同于**官方文章里的完整 Super-agent：没有常驻云端，也没有接入群聊、邮件、日程等外部事件源，没有对应的 Trigger 两级过滤、订阅直通、投机执行、外部 Watchdog，不能无人发消息时自行待机启动；只监听宿主自身的会话轮次起止/收尾与工具调用事件来回执、防呆与单轮超时提醒。它是让个人用户在单个 DSH 环境中先长出 Router/Worker 雏形的最小起点，不是完整 Super-agent 的实现，也不是 DSH 官方内置功能。

## 四个工具与自动回执

插件提供四个会话工具，参数与真实行为如下；工作收尾时由回执机制自动送回结局，不占第五个工具。

| 工具 | 用途 |
| --- | --- |
| `create_session` | 派发：在指定位置开新工作会话，把任务排进去，并记台账 |
| `session_message` | 续投：给已有会话补一条消息，不新建、不重放历史 |
| `read_session_transcript` | 读回：按 id 读回最新若干条消息与当前状态 |
| `list_dispatched_sessions` | 看台账：列出自己派过的单与此刻状态 |

```
create_session(title, prompt, workspace? | folder?, preset?, requires?, permission?, model?, effort?, team_mode?, return_to?)
session_message(sessionId, message)
read_session_transcript(sessionId, last?, full?)
list_dispatched_sessions(limit?, all?, full?)
```

### `create_session`

在指定位置开一个新会话，把提示词排进去。返回新会话 id、落位、本次选项（含请求的 `preset` / `permission` / `model` 等）、台账路径与 `presetNote`；按需附带 `permissionNote`、`modelNote`、`ledgerError`。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 新会话名称，显示在会话列表里。宿主改名失败时仍照常派发，结果注明保留默认标题 |
| `prompt` | 是 | 投进新会话的任务正文，排队投放。插件原样投出，不追加任何要求段；台账只记原文开头 200 字 |
| `workspace` | 二选一 | 工作区 id 或精确路径；仅 `allowVariableWorkspace: true` 时可由调用方显式传 |
| `folder` | 二选一 | 一个已存在、且位于某个已注册工作区内的文件夹路径；仅 `allowVariableWorkspace: true` 时可由调用方显式传。按所属工作区落位，不生成未分组会话 |
| `preset` | 否 | agent 预设。默认不传，跟随 `launch-options.json` 的 `preset`；只有用户明确要求改档时才显式传。详见下文「预设与能力面」 |
| `requires` | 否 | 这一单必须具备的能力数组，只核对预设的声明清单。详见下文 |
| `permission` | 否 | 权限档名，由宿主判定。详见下文「权限档」 |
| `model` | 否 | 写成 `provider/model`。不传且配置为空时跟随宿主全局默认；详见下文「模型与 effort」 |
| `effort` | 否 | 推理档位；只在模型被钉住时生效。不传时沿用派活会话自己的档位 |
| `team_mode` | 否 | `true` = 建会话后、投提示词前开启宿主 agent-team 模式。宿主没有该能力或开启失败：归档会话、整单报错，并补写 `failed` 台账。不传时取配置（内置默认 `false`） |
| `return_to` | 否 | 回执目标，也决定台账的 `dispatcherSessionId`，并作为 effort 回退与 agy 判据所看的目标会话。省略时用派单会话。通用环境只认显式 `session-…`；启用 DSBot 可选身份行后也可写 Bot 身份，详见「DSBot 身份解析」 |

#### 位置怎么定

- 默认 `allowVariableWorkspace: false`：调用方显式传 `workspace` 或 `folder` 一律报 `workspace-override-disabled`，不建会话；只用配置里的默认落点。
- 没显式传位置时，按配置 `workDir` > `workspace` > `folder` 取一个；显式给了任何一项就整段不看配置位置。
- `folder` 与 `workDir` 必须是已存在的目录，并且落在某个已注册工作区内：插件按最长路径前缀（大小写不敏感、按路径边界比较）找到所属工作区，用它的 `workspaceId` 建会话。目录不存在报 `folder-missing`；不在任何已注册工作区内报 `folder-outside-workspace`。不会生成未分组会话。
- `workspace` 按 id 或精确路径查宿主已有工作区；认不出报 `workspace-unknown`，不回落默认工作区。
- 两边都没有可用位置时报 `no-placement`。默认配置里三个位置都是空、`allowVariableWorkspace` 为 `false`，所以第一次使用要先在设置里配默认落点，或打开 `allowVariableWorkspace`。

#### 预设与能力面

- 默认不传 `preset`，按 `launch-options.json` 的 `preset` 走（内置初值 `auto`）。
- 配置 `auto`：每次派单取宿主当前默认预设；宿主没设默认档才兜底 `standard`；宿主默认档若是未知或损坏，整单失败、不建会话。
- 配置或工具显式写 `default`：不取宿主默认档，直接落 `standard`。
- 配置或工具写具体档名：先向宿主校验；未知报 `preset-unknown`，损坏报 `preset-broken`，都不建会话。工具显式传的非空档名压过配置。
- 显式传 `auto` 不是缺省：按普通档名查宿主名单，通常报 `preset-unknown`。空串或纯空白等同没传。
- agy 守门：只有工具或配置点名了一个具体档（不是 `standard` / `default`），且这一单目标 provider 解析为 `agy` 时，才强制改为 `standard`。目标 provider 优先看显式或配置的 `model`，否则看派单会话（给了 `return_to` 时是解析后的回执目标会话）当前模型。配置为 `auto` 时守门不介入；若宿主默认档不是 `standard` 而目标会是 `agy`，需显式传 `standard` 或把配置写成具体档名。
- 结果里的 `presetNote` 写明最终落在哪档、依据是什么（工具或配置点名 / auto 取宿主默认 / auto 兜底 / default 落座 / agy 覆盖）。台账只在 `preset` 有明确落座值时记这个字段。

`requires` 是单次参数，按最终生效的预设核对它的声明插件清单，不检查新会话启动后的真实工具表。可以写：

- 能力标签：`files`、`edit`、`write`、`search`、`bash`、`subagent`、`workflow`、`skill`、`web`、`document`、`cordis`、`plugins`、`todo`、`jobs`、`schedule`、`present`、`ask`、`plan`；
- 工具名：`read`、`write`、`edit`、`glob`、`grep`、`bash`、`task`、`subagent`、`web_search`、`web_fetch`、`cordis_inspect`、`todo`、`job_list`、`schedule_view`、`present`、`ask_user_question`；
- 包名：`@scope/pkg`，该档声明了这个包或它的子路径模块就算命中。

MCP 工具（`mcp__…`）挂在 profile 层，不属任何预设的声明面，写进 `requires` 必定判缺；`mcp` 标签同理（没有任何内置档声明它）。两者都报 `preset-surface-missing`。认不出的条目报 `requires-unknown`；宿主给不出预设声明清单报 `preset-surface-unreadable`；缺任何一项报 `preset-surface-missing` 并列出缺什么、该档声明了什么。以上都整单失败、不建会话。空数组或全是空白等于没有要求。

#### 权限档

- 档名由宿主判定，插件不改写。常见档：`read-only`、`workspace-write`、`danger-full-access`、`auto`。
- 内置缺省是 `danger-full-access`；首次生成配置模板时可能写入宿主当时的默认权限档（见「启动配置」）。配置或工具给出非默认档时，按原值请求宿主。
- 没给权限档，或配置为内置默认 `danger-full-access`：派单默认请求 `danger-full-access`。若宿主没有 `commands.execute`，这一步设不了档，就沿用宿主默认，并在结果里用 `permissionNote` 说明。
- 工具显式给了权限档，或配置里写的是非内置默认档，但宿主没有 `commands.execute`：整单失败 `host-missing`，不建会话。
- 要 `auto`（工具显式传，或配置里是 `auto`）：宿主权限名单明确没有 `auto` 时整单失败 `host-missing`，不建会话；名单读不到则照常交给宿主的 `/permission` 判；宿主没有 approval 服务也整单失败。
- `read-only`、`workspace-write` 与 `auto`：建会话后、投提示词前，插件把审批策略压成 `never`。无人值守时审批或 auto reviewer 拒绝就直接拒绝，不会弹窗干等；`auto` 下宿主仍会逐次审查工具调用。其他档不改审批策略。
- 权限档设不上、或上述审批策略写不进：归档这个会话并整单报错；归档失败会在错误里说明会话可能还留在列表。成功时结果与台账按请求的档名记录，实际生效以宿主会话记录为准。

#### 模型与 effort

- 不传 `model` 且配置 `model` 为空：新会话跟随宿主当前全局默认模型；插件不调用 `selectModel`，建后从新会话回读实际模型，写进结果与台账。回读失败不阻断派发，只是不记 `model`。
- 显式传 `model` 或配置非空：必须写成 `provider/model`——按第一个斜杠分开，两边都要有内容；`model` 部分可以再含斜杠。建会话后、投提示词前调用宿主 `selectModel` 钉住。钉死失败不阻断投递：结果带 `modelNote` 提醒可能落回宿主默认，台账仍记请求的 `model`。
- `effort` 只在模型被钉住时生效：给了就随 `selectModel` 传；没给就沿用派单会话自己的推理档位（给了 `return_to` 时是解析后的回执目标会话的档位）。没钉模型时 `effort` 不起作用。

### `session_message`

给一个已存在的会话补一条消息，不新建会话、不改会话状态。原样投递。

- 宿主报 `running`：用 `mode: 'steer'` 插进正在跑的那一轮，它下一步就读到，不用等这一轮结束。结果标 `mode: 'steer'`、`targetState: 'running'`；回显才说 Steered。
- 宿主报 `idle`：用 `mode: 'queue'` 把原话排回同一条会话接着做，不另开、不重放整段历史。台账里在不在途不拦续投。结果标 `mode: 'queue'`、`targetState: 'idle'`；回显说已排回同一条 idle 会话，不说 Steered。
- 宿主没报可识别的状态：按仍在跑处理，用 `steer` 投（`mode: 'steer'`），结果标 `targetState: 'unreported'`；回显只说宿主没报状态、无法确定此刻是 running 还是 idle，不冒充 idle，也不建议另开会话。
- 宿主不认识的会话 id 直接拒绝，什么都没投；宿主明确回 `false` 或抛错如实报错，不假装投进去了。单次投递上限 10 秒。成功只表示宿主已受理，不说「它已经看过」——那只有读回才能证明。

### `read_session_transcript`

按 id 读回会话最新若干条消息与当前状态。`sessionId` 必填；不给就报错，不去猜台账里最近那一单。`last` 范围 1..200、默认 40，越界夹到边界。

- 只取真人输入（`source.kind` 为 `user`）与助手正文；工具调用、工具结果、推理块不展示。单条消息最多显示前 2000 字符；超出时截断，并在末尾标出该条的总长度。
- 状态优先问宿主：宿主报 `running` / `idle` 就用它，输出里写明来自宿主；拿不到才从会话事件推断，输出措辞不同，不把推断冒充宿主结论。
- 历史读回上限 20 秒。台账读不出来不挡读会话，但会如实带出 `ledgerError`。对台账里的单，读一次会把已读位置记进台账，用于列表里的新增事件数与「已读免推」。
- `full: true` 只绕过在途限流，不改变返回条数或截断；要更多内容请增大 `last`（最多 200 条）。

### `list_dispatched_sessions`

倒序列出台账里的派送与此刻状态：还在跑 / 上一轮已结束 / 还没起跑 / 读失败。`limit` 范围 1..20、默认 5。

- 默认只列本调用方自己派的单子（按台账 `dispatcherSessionId` 与调用方会话 id 比对）；`all: true` 列全部。
- 每条只读回状态与已读位置，不改台账、不拉正文。台账读不出来时直接报原因，不伪装成「还没派送过」。
- `full: true` 只绕过在途限流，不改变返回内容。

## 启动配置（launch-options.json）

落点：`$DSH_HOME/worksession-create/launch-options.json`；可用 `DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS` 整体改路径。`DSH_HOME` 缺省 `~/.dsh`。每次 `create_session` 都读这份文件。

优先级：工具显式参数 > 配置文件 > 内置默认。配置写错（未知字段、类型不对、非法 `model` 等）整单报 `config-invalid`，不建会话。

### 第一次生成时，模板初值来自宿主当时的默认参数

文件不存在时，插件生成一份带整行 `//` 注释的模板。初值不是写死的占位值，而是生成那一刻读宿主「新建会话」的当前默认参数：

- `model` ← 宿主当前默认模型（写成 `provider/model`）；
- `effort` ← 该默认模型的推理档位；
- `permission` ← 宿主当前默认权限档；
- `team_mode` ← 宿主 agent teams 的默认开关；
- `preset` 恒为 `auto`（不抄宿主默认档；跟随发生在每次派单那一刻）；
- `workspace`、`folder`、`workDir` 为空串，`allowVariableWorkspace` 为 `false`；
- `turnTimeoutMinutes` 恒为内置缺省 `5`（分钟），不从宿主抄，也不受宿主默认变化影响。

任一项读不到或读取抛错，只该项回落内置默认。**生成之后，这份 JSON 就是唯一事实源**：宿主默认再变化不会回写。要跟随就改文件，或删掉文件让它按当时宿主默认重新生成。

有两个直接后果：模板若把当时的 `model` 抄成非空值，之后每一单都会按这个模型钉住，不再随宿主默认变化；想持续跟随宿主默认，把 `model` 留空。权限档同理：模板抄到的权限档会成为配置值，每单按它请求。

### 字段

| 字段 | 内置缺省 | 说明 |
| --- | --- | --- |
| `model` | `""` | 空 = 跟随宿主全局默认；非空 = 每单钉到该 `provider/model`。首次生成的模板可能已填入宿主当时默认 |
| `effort` | `""` | 空 = 钉模型时沿用派活会话档位；只在模型被钉住时生效。首次生成的模板可能已填入宿主当时默认 |
| `permission` | `"danger-full-access"` | 派出会话默认请求的权限档。首次生成的模板可能已填入宿主当时默认 |
| `preset` | `"auto"` | `auto` = 每次派单取宿主当前默认档、没设才兜底 `standard`；`default` = 直接落 `standard`；其他 = 具体档名。首次生成恒为 `auto` |
| `team_mode` | `false` | `true` = 每单开启 agent teams。首次生成的模板可能已取宿主默认 |
| `allowVariableWorkspace` | `false` | `false` = 不接受调用方显式传 `workspace` / `folder`，只用本文件默认落点；`true` = 允许显式传，但 `folder` / `workDir` 仍须映射到所属已注册工作区 |
| `workspace` | `""` | 默认工作区（id 或精确路径）；非空且无 `workDir` 时优先于 `folder`，会话真正挂入该工作区 |
| `folder` | `""` | 默认文件夹；只在 `workspace` / `workDir` 为空时生效；落位时映射到包含它的已注册工作区 |
| `workDir` | `""` | 默认落点目录；非空时优先于 `workspace` / `folder`；落位时同样映射到所属已注册工作区 |
| `turnTimeoutMinutes` | `5` | 派单对话（Bot 自己的当前会话）单轮运行超时提醒阈值，单位分钟；非负有限数（可小数），上限 35791（受计时器延迟上限约束）。同一轮连续运行超过阈值只提醒一次，下一轮重新计时；`0` 或空串 `""`（UI 留空／纯空白）表示关闭。仅对 Bot 当前会话生效，需启用 DSBot 身份行；旧配置缺该字段按默认 5 读 |

位置定序再写一遍：显式 `workspace` / `folder` > 配置 `workDir` > 配置 `workspace` > 配置 `folder`。四个都没有就报 `no-placement`。

### 设置页

宿主提供 Web 服务时，插件详情页里有一张设置表单，可改 10 个字段：`model`、`effort`、`permission`、`preset`、`team_mode`、`allowVariableWorkspace`、`workspace`、`folder`、`workDir`、`turnTimeoutMinutes`；`title` 是只读行，每单必带，不进配置。保存会先校验（未知字段、错类型、未知 preset / workspace、不存在的目录、非数字／负数的阈值等一律拒绝且不写盘），再原子写入并回读核对。没有 Web 面板时直接编辑 `launch-options.json` 即可。

`turnTimeoutMinutes` 在表单里是数字框，标签「单轮超时提醒（分钟）」，默认显示 `5`。框里填非负数字（可小数）即启用；填 `0` 或清空留白即关闭，保存后回显 `0` 或空。框下的提示写明：仅对 Bot 自己的当前会话生效（工作会话、子代理、普通用户会话不提醒）；同一轮连续运行超过阈值只提醒一次，下一轮重新计时；只 steer 插一句收尾提醒（判断或几步内能收尾的直接做完，做不完写 handoff 交给工作会话），不自动停、不取消、不改权限、不打断工具调用；改动从下一轮开始生效。数字框的输入由服务端归一成数字或空串后校验；直接手工编辑配置文件时，`turnTimeoutMinutes` 只接受数字或空串，`"5"` 这类非空字符串、负数、`null` 等错类型都报 `config-invalid`。

旧配置没有 `turnTimeoutMinutes` 时，读取与界面回显都按默认 `5` 分钟，不迁写磁盘；只保存其它字段时旧文件可以继续缺这个键。第一次在旧文件上保存这个新字段时，因为文件里还没有唯一命中行，会走整份重排并返回 `reordered: true`（界面会提示注释可能丢失），这是既有逐行替换逻辑的边界。

## 派完自动回执

派发时插件会自动把一段**最终回复格式要求**附进工作会话收到的提示（幂等：提示里已带这段要求就不重复追加）：最终回复按「结论与下一步动作在前 → 单独一行 `[DISPATCH DETAILS]` → 过程/细节」组织，第一段给结论、关键数字/证据与派单方接下来要做的动作，标志之后只放过程、改动明细与测试日志。派单方写的 `prompt` 原文保持开头不变，台账 `promptHead` 与失败记账仍取原 prompt；续投（`session_message`）不追加。插件不拦被派会话调用弹窗类工具。

### 完成回执

一轮**正常收尾**（宿主报 `turn/end.reason.kind === 'completed'`）后，满足以下条件就自动把该轮最后一条助手正文回交派单方，不要求正文带任何标记：

1. 这一轮结束后安静满 **120 秒**，期间没有新的一轮开始。新一轮开始会立即作废上一轮尚未投出的待投回执（账上标 `superseded`）并清掉内存里的静默定时器，只在最后安静下来时判最新一轮。
2. 到点后宿主复核目标会话为 `idle`；报 `running`、认不出的状态都不投，留待重试。
3. 它自己派出去的活都已停下：台账里 `dispatcherSessionId` 指向它、且不是它自己的子会话，宿主报 `idle` 才算停；解析不到（已销毁）也按已停算。只要还有一个不是 `idle` 就不投，留待重试。
4. 投递前再用账上的 `turn`、`headSeq` 对照宿主当前会话事件页与状态：账上那一轮已不是该会话当前最新结束轮、或已有更新轮在跑／结束后已另记时，旧账关闭不投（`superseded`）。

回执正文先按**第一条独占一行的 `[DISPATCH DETAILS]` 标志行**切片：整行去首尾空白后恰等于标志才算标志行，行内出现或写在代码围栏里的都不算，多条标志时第一条生效。命中且标志前有非空内容时，回执只带标志之前的文本（去掉尾部空白），标志本身与其后的过程、明细、日志留在转录里（用 `read_session_transcript` 读回）。没有标志、或标志之前没有非空内容（标志在最前面/前面只有空白）时，回退为**该轮最后一条有文本的 assistant 消息原文**（去掉首尾空白，读未截断原文）。新旧标记都只当正文内容：插件不解析、也不去除旧标记（`[DISPATCH DONE]`、`[DISPATCH BLOCKED]`、`[NEEDS USER]` 等），新标志同样**不是完成门**——完成判定仍由宿主状态与 turn 结束决定，正文是否算完成由派单方读内容判断。

读不到正文、拿不到事件序号、最后几条事件里没有助手文本或正文为空时，插件仍落一条**待投的仅说明回执**（不记 `abandoned`）：首行照常认单，正文说明正常结束但正文不可读或为空并给出会话 id，`deliver` 会照常投递；暂时读不到的按既有退避规则再试，投成或明确收口（如重试耗尽）时才结清。这类回执沿用异常结局账的先例，以收口时刻 `endTime` 作 `headSeq` 与去重键。

**已经读过就不重复推**：投递前比较台账里这一单的 `lastReadSeq`（读到哪了）与目标会话的终态位置。`lastReadSeq` 由 `read_session_transcript` 更新，不区分是谁读的；只要它已到终态，就跳过完成回执，并记下 `notifiedAt` 收口。只读到中间过程仍照常投。这条只适用于完成回执。

**回执长什么样**：首行永远完整、不参与截断，格式为

```
[Dispatch receipt · <title>] · session <sessionId> · ended <YYYY-MM-DD HH:MM:SS> (turn N, reason: completed)
```

首行不再带模型写的状态标记。第二段起是**被派会话最终答复按标志切片后的正文**（见上：无标志时为整段原文，均去掉首尾空白），最多 12000 字符；超出会截断，并提示用 `read_session_transcript` 读回该会话的原文——读回时单条消息最多显示前 2000 字符，并在末尾标出该条总长度；超出部分不会显示。也就是说完成回执会把最终答复搬进派活方上下文，发长报告时请在任务里要求它把正文落盘、回复只给摘要。

投递用 `controller.prompt(mode: 'queue')` 排给派活方，不打断它当前这一轮；带稳定的 `requestId`，同一张回执不会投两次。单次投递上限 10 秒。

### 异常收尾：结局回执

`turn/end.reason.kind` 不是 `completed` 的，都算异常收尾：`aborted`、`interrupted`、`error`、`blocked`、`max-tokens`，以及缺失或认不出的原因（缺失或空白记 `unknown`；认不出的非空值原样保留，最长 40 字符，正文用兜底说明）。它们不等 120 秒、不等任何标记，当场记一条结局账并投结局回执（仍由宿主 `reason` 生成事实性首行，可能不完整的输出读不到也不丢）：

- 首行标记是 `[DISPATCH ENDED: <kind>]`，不检查 `idle`、子会话或「已读免推」，也不写 `notifiedAt`。
- 正文说明宿主报的结局；若读得到末条助手文本，会附一行「可能不完整的输出」（取最终答复第一个有内容的行，去掉行首 markdown 标记，最多 200 字符；英文标签仍是 `last output (may be partial)`；旧标记只当正文原样带出）。读不到正文不影响投结局回执。
- `blocked` 的提示是：会话停在等审批或答问，批下来宿主可能自己接着跑，别急着重派。其他结局提示：这条会话不会自己继续，要续跑用 `session_message` 续投同一条，或重新派一次。

结局回执与完成回执走同一套投递、落盘与重试；同一单又收尾一次时，还没投出去的旧账会被新结局顶掉（`superseded`），只投最新那条。新一轮 `turn/start` 到达时，上一轮尚未投出的待投回执同样立即标 `superseded` 作废。

### 回执落盘与重试

「欠派活方一条回执」先写进盘上的回执账，再投递。默认落点是 `$DSH_HOME/worksession-create/receipt-outbox.json`；若用 `DSH_WORKSESSION_CREATE_LEDGER` 把台账搬到别处，回执账默认跟着台账目录走；`DSH_WORKSESSION_CREATE_OUTBOX` 可单独指定路径。

- 正常收尾的 `turn/end` 一到就把待办写进账（不等 120 秒）；异常收尾先落结局账再投。写入是临时文件 + 原子替换，读改写串行。新回执记录不写 `mark` 字段；旧盘上带 `mark`／`no-mark` 的账仍可照常读取、不损坏、不需手改，新代码不据旧标记改变动作。
- 插件加载并挂上会话事件监听后，立刻重试盘上还欠着的回执；之后用单槽定时器退避重试：30 秒 → 60 秒 → 120 秒 → 300 秒 → 600 秒，之后每 600 秒一次；单条重试最多 40 次，用尽记 `abandoned (max-attempts)`。
- 状态有三种：`pending`（还欠着，不按时间清理）、`delivered`（已投出）、`abandoned`（放弃并记原因）。已收口的账保留 24 小时；总条数上限 100，`pending` 不参与淘汰，超限从最旧的已收口账丢起。
- 放弃原因包括：派活方会话已不存在（`dispatcher-gone`）、被同一单更新的结局或新一轮顶掉（`superseded`）、重试次数用尽（`max-attempts`）、台账修剪丢掉未记 `notifiedAt` 的单（`record-gone`）。旧账里可能还有 `no-mark`、`unreadable`、`not-completed`，它们只用于读取历史记录，新代码不再新增。
- 回执账是尽力而为的持久化：读写失败只记日志，不使派送失败；没记上盘的那一张重启后无法补投，已记上但暂读不出的留待下次重试。`DSH_WORKSESSION_CREATE_OUTBOX_DISABLE=1` 可关掉落盘（进程内照旧尝试投递，但不退避重试，重启也不补投）。

回执不是无条件必达：派活方会话已经不在、记账失败又遇上重启、重试耗尽等情况会放弃或补不了；能记的都会在回执账留下明确状态和原因，不把没投出去写成已送达。读不到正文的完成回执也照常落账、照常投递与重试，不会静默扣住，也不会永远留在 `pending`。


## 派送台账

落点：`$DSH_HOME/worksession-create/dispatched-sessions.jsonl`，可用 `DSH_WORKSESSION_CREATE_LEDGER` 整体改路径。

每次 `create_session` 成功追加一行 JSON：会话 id、标题、落位、派送时刻、原提示词开头 200 字、本次的选项记录（`preset` / `permission` / `approvalPolicy` / `model` / `effort` / `team_mode`，有值才记），以及回执目标 `dispatcherSessionId`（默认是派单会话；给了 `return_to` 则是解析后的目标）。启用 DSBot 身份行并认出目标所属 Bot 时还会记不透明的 `dispatcherRef`；用了 `return_to` 时记 `returnTo`。钉模型失败时 `model` 仍是请求值；预设被 agy 覆盖时会另记 `presetOverriddenFrom`。

- 权限或 `team_mode` 在会话已建之后失败：归档会话、整单报错，并尝试补写一条带 `failed` 的台账（失败行只记当时已有的字段；写不进时错误会提示手动记下 id），便于事后找到那个空会话。提示词投递失败走另一条路：归档并报 `prompt-failed`，不写台账。
- 读回会在台账追加已读位置（`lastReadSeq` / `lastReadAt`）；完成回执送达（或按已读免推跳过）后追加 `notifiedAt`，结局回执不写它。读取时同一 `sessionId` 以后写的为准，坏行跳过；文件不存在当空账，文件存在却读不出来如实报错，不当成空。
- 台账写失败不使派送失败：会话已经建出来并在跑，结果带 `ledgerError` 并提示手动记下 session id。该单没进台账，之后不会被自动回执，也不会出现在 `list_dispatched_sessions` 里——回执只认台账里本插件派出去的会话。
- 默认保留最近 100 个会话。超限时整份重写为最新 100 个；回执账仍在引用的会话保留，还会为保住至少 5 条已通知时长样本（`dispatchedAt` + `notifiedAt`）多留几条，所以实际条数可能多于 100。被剪掉且未记 `notifiedAt` 的派单（有派单方、非自派），会在回执账补一条 `abandoned (record-gone)`（关掉落盘时除外）。

## 启动自检

插件加载时若没设 `DSH_AUTORESUME_DISABLE=1`，会做一次重启接续检查：读盘上的接手指针，给指针指定的会话投一条唤醒消息。它只消费指针，不生成指针；没有指针就只记日志、安静跳过。

- 目录：`DSH_AUTORESUME_STATE_DIR`，未设则 `$DSH_HOME/worksession-create`。指针文件 `restart-pending.json`，确认记录 `restart-pending.ack.json`。
- 指针必须是 JSON 对象，且有非空字符串 `written_at` 与非空字符串 `notify_session_id`；缺任一就不投。目标只认 `notify_session_id`，不猜主会话、不遍历会话列表。
- 首次在加载后约 6 秒尝试；只有投递失败才再试，间隔 12 秒、20 秒，最多三次。单次投递上限 10 秒；定时器 `unref`，不阻塞宿主启动或退出。
- 投递走 `controller.prompt(mode: 'queue')`，不新建会话、不改会话状态，也不先 `resolveAgent`。唤醒正文固定为：`[重启自检] 宿主已重启（上一个宿主 pid …）。盘上有接手指针：<指针绝对路径> —— 先读它再动手，不要凭记忆。` 不抄指针正文。
- 幂等只看 `written_at`：确认记录里的 `written_at` 不早于指针的就跳过。投递成功才写带 `written_at` 的确认；失败也写一份记录但不写 `written_at`，所以下次启动仍会重试。确认记录读不出、坏 JSON 或没有 `written_at`，都当作还没确认。
- 关闭：`DSH_AUTORESUME_DISABLE=1`，在读任何文件前判断，连定时器都不注册。

## 派单对话单轮运行超时提醒

对象是 DSBot 里的**派单对话**：Bot 自己的当前会话（状态文件 `bots[*].sessionId`，不写死 Bot 名单或数量）。工作会话（含本插件派送台账里的目标）、工作会话派生的子代理、普通用户会话都不在对象内；旧 `segments[]` 也不算当前会话。身份判断沿用同包可选 DSBot 身份行的 `isCurrentBotSession`，不另读一套 Bot 状态；没有身份行／没启用它／读不到 Bot 状态时，这条提醒静默不触发，插件其余功能照常。

- **计时按墙钟一轮。** `turn/start` 到达时记开始；到点由每个在跑的合格 Bot 会话各自的**一个 `unref` 计时器**触发。同一轮只提醒一次：重复的同一轮 `turn/start` 不重置，宿主拒收或抛错也不在同一轮重试；`turn/end` 立即清掉计时器并中止在途的提醒等待，下一轮 `turn/start` 重新计满阈值。每个 `turn/start` 现读 `launch-options.json` 的 `turnTimeoutMinutes`，所以 UI 改动从下一轮开始生效；不轮询、不常驻扫描、不写盘状态。
- **到点复核。** 到点时再核一次「仍是 Bot 当前会话」且「不在派送台账目标侧」；Bot 当前会话已切走或该会话已入账为工作会话就不投。随后用宿主只读的 `sessionController.resolveAgent(sessionId)` 确认目标此刻 `status === 'running'`：报 `idle`、认不出的状态、取不到或查询抛错都不投——宿主 `prompt(mode: 'steer')` 对 idle 会话会开新 turn，提醒只插进正在跑的那一轮，不把 idle 会话叫醒。台账读不出、身份/状态确认失败时宁可不提醒并记一行声。
- **动作只有 steer。** 先只读确认 `running`，再只调用现有宿主通道 `sessionController.prompt({ requestId, sessionId, mode: 'steer', content: [{ type: 'text', text }] }, signal)`，把下面这段普通消息插进正在跑的那一轮；宿主成功返回 `{ accepted: true }`，拒收/失败一律抛错，由本插件记一行日志、同一轮不重试。不调用 `cancel` / `stop` / 归档、不改权限、不停本轮、不打断正在进行的工具调用，也不调用任何模型或摘要服务。宿主把 steer 放进 `next-step`：当前 step 与工具继续跑完，下一步由原会话自己读到这句提醒；插件没有另起模型调用，也没有生成摘要。`signal` 是 10 秒 `AbortSignal.timeout` 与卸载中止信号的组合；宿主只在入口检查它，不保证入口之后的投递在 10 秒内返回。
- **提醒文案（N 取当次阈值，不写死）。**

```text
[单轮运行超时提醒] 本轮已连续运行超过 <N> 分钟。先看当前在做什么：如果只是判断、汇报，或几步内能安全收尾，就直接做完并给出结果。如果是执行、探查、调试、长时间测试这类会越做越大的工作，就不要再开新的排查、测试或长命令；能做完就做完，做不完就如实说没做完、在本轮停下收尾。停下时写一份简短 handoff（已完成到哪、证据与文件路径、卡在哪、下一步动作和约束），交给工作会话继续：已有对应工作会话用 session_message 续投，没有就用 create_session 新建；交完结束本轮。这只是提醒：不会自动停止或取消本轮，也不打断正在进行的工具调用。
```

- **文案只讲收尾策略，不是停手命令。** 先看当前在做什么：判断、汇报或几步内能安全收尾的直接做完给结果；执行、探查、调试、长时间测试这类越做越大的工作不再开新的排查、测试或长命令，能做完就做完，做不完如实说没做完并在本轮停下；停下时写简短 handoff（已完成到哪、证据与文件路径、卡在哪、下一步动作和约束），已有对应工作会话用 `session_message` 续投、没有就用 `create_session` 新建，交完结束本轮。文案不要求工作会话写任何标记，也不改变机制：计时、触发时机、对象守门、一轮一次、只 `steer`、不自动停/取消、不打断工具调用都照旧。

- **关闭与校验。** `turnTimeoutMinutes`：内置默认 `5`（分钟）；`0` 或空串（UI 留空／纯空白）关闭，不读身份与台账、不排计时器。非负有限数（可小数，上限 `35791` 分钟）才合法；非空字符串、负数、`null`、超上限都按 `config-invalid` 拒绝；旧配置缺该字段按 `5` 读。提醒路径读到坏配置时只记一行声、不排计时器、不抛。字段与 UI 语义见上文「启动配置」「设置页」。
- **清理与回退。** 监听器挂在 Cordis `ctx.on('session/event')`（fiber 卸载自动摘），同时在 `ctx.effect` 里登记清理：卸载／热重载时摘监听器、清空所有计时器、中止在途等待。没有 `effect` 的极简 ctx 可由返回句柄的 `dispose()` 做同一件事。回执监听与其它既有后台动作不受这条计时器影响。
- **边界。** 计时只在内存：宿主重启（含硬杀、崩溃）后正在跑的那一轮不会补提醒，也不为它落盘或轮询；重启后新的 `turn/start` 照常计时。阈值按收到 `turn/start` 的时刻起算，事件分发本身有毫秒级延迟。`turn/end` 先到会同步取消，`fire` 在等待台账/状态后还会再查取消；但宿主 `prompt` 只在入口检查 `signal`，入口之后不再中止——若本轮收尾恰好发生在 `prompt` 已进入、`agent.steer` 尚未执行之间，极端微任务竞态下提醒可能落到刚 `idle` 的 Bot 上，由宿主按原会话起一个新 turn（内容仍只是这条提醒）。这是 `prompt(mode: 'steer')` 通道本身的窄边界，插件用「到点前查 `running` + 再查取消 + 入口 signal」把窗口压到最小，但无法彻底消除。只有发 `turn/start` / `turn/end` 的普通会话才会被看到；把 DSBot 身份行关掉、或非 DSBot 环境，不会触发本提醒。

更新插件源码或构建产物后，需要由用户重载插件／重启宿主才会加载新代码；插件自身不重启宿主。

## 防呆

工具调用前由宿主的 `tools/pre-execute` 事件做机械检查，只涉及 `ops_bash` / `pwsh` / `bash`、`terminal_open` / `terminal_send`、`schedule_create`、`read_session_transcript`、`list_dispatched_sessions`；其他工具不碰。守卫自身出错一律放行，不挡无关调用。拒绝提示统一为中文「工具调用被拦下：<事实>；可以改为：<出路>」。

### 一、后台任务只给工作会话

「工作对话」只看本插件台账：调用方会话出现在台账某条派送的**目标**一侧（`sessionId`）就算；它派生的子代理也算——先沿宿主 `subagents.rootOf` 追到子代理树根，没命中再沿 `origin: 'subagent'` 的 `parentSession` 链往上找（最多 32 层）。其余都是非工作会话：主会话、用户会话，以及它们派生的子代理。判据不读 DSBot 状态，也不依赖任何特定运行环境。

| 场景 | 行为 |
| --- | --- |
| 非工作会话：`ops_bash` / `pwsh` / `bash` 带 `run_in_background: true` | 直接拒绝；带 `script_path` 也一样拒 |
| 非工作会话：`terminal_open` / `terminal_send` | 直接拒绝，不做 sleep 文本扫描 |
| 非工作会话：shell `command` 含单个 ≥20 秒的 `sleep` / `Start-Sleep` 时长（含复合命令） | 无条件拒绝，不看有没有在途派单。`script_path` 内部、code-mode 内部与变量时长的等待不扫，属已知边界 |
| 非工作会话：前台短命令、短等待 | 放行 |
| 工作对话（台账目标及其子代理）：后台任务、终端、前台长等待 | 放行；单件后台活跑完后用 `job_output({wait: true})` 取输出。工作对话自己还有在途派单时，这三类照样放行 |

### 二、在途派单期间少轮询

「在途」指调用方作为 `dispatcherSessionId` 的派单里，还有没记 `notifiedAt`、且目标此刻被宿主报为 `running` 的。结局回执不写 `notifiedAt`，所以异常收尾后目标若仍 `running`，仍算在途。

- `list_dispatched_sessions`（非 `full`）：有在途派单时，同一调用方 10 分钟内只放行第一次；再列被拒，提示等回执自动到达。
- `read_session_transcript`（非 `full`）：读一个仍在运行、尚未回执的台账目标时，同一调用方对同一目标 10 分钟内只放行第一次；再读被拒。目标已停、完成回执已处理（记了 `notifiedAt`）或不在台账则放行；这一条不要求调用方还有别的在途派单。
- `schedule_create`：有在途派单时，短定时器被拒——判据只看 rrule 的 `DTSTART` 不晚于当前时刻 +10 分钟（过去的时间也算），或 `FREQ` 为 `SECONDLY` / `MINUTELY`；`target` 为 `new` / `new_once` 除外。没有 `DTSTART` 的非高频规则、以及 `DTSTART` 在 10 分钟之后的照常。
- `full: true` 绕过读与列表的限流，但不改变返回内容或条数。
- 限流状态在内存里，进程重启即清空；被拒的那次不刷新窗口。

## DSBot 身份解析（同包可选行，不是产品前提）

核心不依赖 DSBot。`cordis.patch.yml` 随包声明两行：核心行 `worksession-create`（`dsh-worksession-create`）与可选的身份行 `dsbot-identity`（`dsh-worksession-create/dsbot`）。身份行在插件页可单独开关。

身份行只在能读出 DSBot 的 Bot 状态时才挂载：默认读 `$DSH_HOME/bot/state.json`（`DSH_BOT_STATE_PATH` 可覆盖），要求 JSON 里有对象形态的 `bots` 表。没有 DSBot、状态文件读不出或坏掉、这一行被关掉，都不会挂载、不报错，核心只走通用路径。它只读状态，不写。

启用且 DSBot 在场时：

- `return_to` 可以写 Bot 的 id、名称、角色、别名或当前会话 id（大小写不敏感）：命中 Bot 且有当前会话时，解析到该会话；命中 Bot 但此刻没有当前会话时，退回 Bot 的 id（不报错，但通常不是有效会话，回执可能记 `abandoned (dispatcher-gone)`）。显式 `session-…` 仍照收；完全没命中且不是 `session-` 开头时报 `unknown-return-target`，不建会话。
- 派单时若能认出目标所属的 Bot（未给 `return_to` 时是派活会话所属的 Bot；给了则看解析后的回执目标），就记下它的 id（`dispatcherRef`，不透明引用）。回执优先投给该 Bot 此刻的会话，而不是派单那一刻的旧会话 id；派活方换了当前会话也能送到。
- 若台账记着派单 Bot，但该 Bot 已不存在或此刻没有会话：只要旧会话还能被宿主解析，就先向它兜底投一次，同时保留待回执继续重试，不静默结清；旧会话也不在时，尝试按 `returnTo` 重新解析，仍不行就记 `abandoned (dispatcher-gone)`。
- 身份行还提供 `isCurrentBotSession(sessionId)`：只回答这个会话是不是某个 Bot 此刻的主会话（`bots[*].sessionId`，不含旧 `segments`）。派单对话单轮超时提醒用它守门；没有这个方法、或身份行未挂载／未启用时，提醒静默不触发，其余身份解析照旧。
- 身份行未挂载或未启用时：`return_to` 只认 `session-…` 字面；回执按台账的 `dispatcherSessionId` 投。

## 数据落点与环境变量

默认数据目录：`$DSH_HOME/worksession-create`，`DSH_HOME` 缺省 `~/.dsh`。路径运行时计算，文档与代码里不写本机路径。

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `DSH_HOME` | DSH 数据根；插件数据目录在其下 | `~/.dsh` |
| `DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS` | 改启动配置路径 | `<数据目录>/launch-options.json` |
| `DSH_WORKSESSION_CREATE_LEDGER` | 改派送台账路径 | `<数据目录>/dispatched-sessions.jsonl` |
| `DSH_WORKSESSION_CREATE_OUTBOX` | 改回执账路径 | 与台账同目录的 `receipt-outbox.json` |
| `DSH_WORKSESSION_CREATE_OUTBOX_DISABLE` | `=1` 关闭回执账落盘；进程内照旧尝试投递，但不退避重试，重启不补投 | 未设置 |
| `DSH_WORKSESSION_CREATE_MARK_FLUSH_MS` | 台账已读/已通知标记的合并落盘窗口，夹在 100–5000 毫秒 | `600` |
| `DSH_AUTORESUME_DISABLE` | `=1` 关闭启动自检 | 未设置 |
| `DSH_AUTORESUME_STATE_DIR` | 改接手指针与确认记录的目录 | `<数据目录>` |
| `DSH_BOT_STATE_PATH` | 改 DSBot 状态文件路径（只给可选身份行读） | `$DSH_HOME/bot/state.json` |

配置的落点只由 `DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS` 或 `DSH_HOME` 决定，不跟着台账搬；启动自检目录只由 `DSH_AUTORESUME_STATE_DIR` 或 `DSH_HOME` 决定，也不跟台账搬；回执账默认跟着台账目录走。

## 安装与设置

要求 DSH `^0.3.0-rc.5`（见 `package.json` 的 `engines.dsh`）：≥0.3.0-rc.5 且 <0.4.0-0，不覆盖 0.4.0-rc.1。

标准安装（npm 新包发布后可用）：

```bash
npx @deepseek-ai/dsh plugin --profile <你的 profile> add dsh-worksession-create
```

把 `<你的 profile>` 换成由 CLI 管理的 profile 名（如 `web`）。`desktop` profile 由 Electron 应用独占管理，对它执行这条 CLI 命令会被拒绝，不能照抄；desktop 侧请走应用内入口，或按下面的本地 `link:` 方式手工配置。该命令把包装进 profile 并加入 bundle；装完需要重启 DSH（重启由用户执行）。`@deepseek-ai/dsh-tools` 与 `@deepseek-ai/cordis` 由宿主加载时提供，不必在 profile 里另装。

本地开发用链路方式装进 profile：在 profile 目录的 `package.json` 里把本插件目录加入 `dependencies`：

```json
"dsh-worksession-create": "link:<本插件目录的绝对路径>"
```

并把 `dsh-worksession-create` 加进 `dsh.profile.bundles`，然后重启 DSH（重启由用户执行）。

`cordis.patch.yml` 随包挂载两行：

```yaml
- insert:
    - id: worksession-create
      name: dsh-worksession-create
    - id: dsbot-identity
      name: dsh-worksession-create/dsbot
```

第一行是核心，必须有；第二行是 DSBot 身份解析，不用 DSBot 时可留可关，没有 DSBot 状态时它惰性不挂载。装好第一次用：到插件详情页配默认落点，或打开 `allowVariableWorkspace`，否则 `create_session` 会报 `no-placement`。

## 失败边界

位置、参数或配置不成立时，**不建会话**，直接返回可读错误；会话已建之后才失败的步骤，能归档就归档，并如实报错。

| 情况 | 结果 |
| --- | --- |
| 缺 `title` / `prompt` | 报 `missing-title` / `missing-prompt`，不建会话 |
| `allowVariableWorkspace: false` 时显式传位置 | 报 `workspace-override-disabled`，不建会话 |
| `workspace` / `folder` 都给，或都没给且配置无默认位置 | 报 `two-placements` / `no-placement`，不建会话 |
| 文件夹不存在 / 不在任何已注册工作区内 | 报 `folder-missing` / `folder-outside-workspace`，不建会话 |
| 工作区认不出 | 报 `workspace-unknown`，不回落默认工作区 |
| `launch-options.json` 写错或读不出 | 报 `config-invalid`，不建会话。首次模板写不出只记日志，本次按内置默认走 |
| `preset` 未知 / 损坏；`auto` 取到的宿主默认档未知 / 损坏 | 报 `preset-unknown` / `preset-broken`，不建会话 |
| `requires` 形状错 / 条目认不出 / 宿主给不出声明 / 缺能力（含 MCP） | 报 `requires-invalid` / `requires-unknown` / `preset-surface-unreadable` / `preset-surface-missing`，不建会话 |
| `model` 不是 `provider/model` | 显式传报 `model-invalid`，配置里报 `config-invalid`，不建会话 |
| 工具显式给权限档或配置为非默认权限档，但宿主没有 `commands.execute`；要 `auto` 但宿主名单明确没有或没有 approval 服务 | 报 `host-missing`，不建会话 |
| `return_to` 解析不出 | 报 `unknown-return-target`，不建会话 |
| `return_to` 命中 DSBot 的 Bot，但该 Bot 此刻没有当前会话 | 退回 Bot 的 id 继续建会话；回执目标通常不是有效会话，可能记 `abandoned (dispatcher-gone)` |
| 宿主缺建会话必需的服务 | 报 `host-missing` 并列出缺哪几项，不建会话 |
| 会话已建，但权限档设不上 / `auto` 或受限档的审批策略写不进 / `team_mode` 开不了 | 归档会话，整单报错，并尝试补写 `failed` 台账（台账也写不进时错误会提示手动记下 id）；归档失败会在错误里说明会话可能还在列表 |
| 会话已建，但提示词投递失败 | 归档会话，报 `prompt-failed`，不写台账；归档失败同样说明 |
| 显式或配置了 `model`，但 `selectModel` 失败或宿主没有该能力 | 不阻断投递；结果带 `modelNote` 提醒可能落回宿主默认，台账仍记请求的模型 |
| 没钉模型，回读宿主实际模型失败 | 不阻断；结果与台账不记 `model`，会话仍按宿主默认运行 |
| 标题改名失败 | 不阻断；结果注明会话保留默认标题 |
| 台账写失败 | 派送仍成功；结果带 `ledgerError` 并提示手动记下 session id；该单不会自动回执，也不进列表 |
| 回执投不出去 | 留 `pending` 退避重试；派活方不在、被顶掉、重试耗尽等记 `abandoned` 及原因，不冒充送达 |
| 防呆拦截 | 该次工具调用被拒、命令未执行；守卫自身异常放行 |

## 不做什么

- **不预装组织，也不规定对话层。** 不写死路由层、工作层、角色、分工规则或工作流，不内置人格、记忆、日程、规划、审批或团队角色；这些由宿主已有工具、技能、日程、插件与 AI 自己的判断按需长出。
- **不是完整 Super-agent。** 没有常驻云端，也没有接入群聊、邮件、日程等外部事件源，没有对应的 Trigger 两级过滤、订阅直通、投机执行、外部 Watchdog，不能无人发消息时自行待机启动；只监听宿主自身的会话轮次起止/收尾与工具调用事件来回执、防呆与单轮超时提醒。也不冒充官方文章里的完整方案。
- **不是多 Agent 工厂、角色框架或工作流模板。** 插件只补四个会话工具与自动回执，不新增模型、不另起独立服务或代理进程；工作会话由宿主会话控制器直接创建。
- **不绑定 DSBot。** 核心不读 Bot 状态、不要求主 Bot 会话；DSBot 身份行只是同包可选能力，不是产品前提。单轮超时提醒只在启用身份行且 DSBot 在场时生效；没有它，其余功能照常。
- **不替代宿主的会话与权限系统。** 不绕过权限档，不替用户批准工具调用；`auto` 下宿主仍会审查每次工具调用，拒绝就是拒绝。
- **不盯工作会话，不做后台轮询、进度扫描、工作 deadline 兜底或自动催办。** 工作派单到期与否由用户自己看，用户手动处理也算结局。后台动作限于：会话收尾事件上的记账与投递、未完成回执的有限退避重试、台账标记合并落盘与按需修剪的单拍维护（默认 600 毫秒、可调 100–5000 毫秒、`unref`；有标记入队、冷启动首次追加或台账已越顶时才挂，到点合并落盘、读缓存/建槽，必要时修剪，不是常驻轮询）、启动自检的有限尝试、派单对话单轮超时提醒（每个在跑的 Bot 当前会话一个一次性 `unref` 计时器，`turn/end`／卸载清除，只 steer 一句，不自动停、不催办工作会话）；工具调用前另有同步防呆检查。
- **不替被派会话自动续跑或重新派单。** `session_message` 由调用方显式调用；回执只通知派活方，不会替它把活接着干。启动自检只按已有指针给指定会话投一条唤醒消息，不新建会话。
- **不硬拦被派会话的工具调用，也不解析正文里的状态标记。** 插件只按宿主 `turn/end` 的事实与静默、`idle`、子派单门（台账子会话与原生 `subagent` 子代理树）决定是否自动回交；正常正文里有没有旧标记不改变动作。
- **不保证 `requires` 的运行时可用性。** 它只核对预设声明面，不保证新会话启动后某个工具一定调得通；MCP 工具不在预设声明面内。
- **不生成未分组会话。** `folder` / `workDir` 必须映射到已注册工作区。
- **不生成接手指针。** 启动自检只读取已有的 `restart-pending.json`，本插件不写这份指针。
- **不保存完整转写。** 台账只记派送元数据与提示词开头，回执账只记待办状态与元数据；正文在宿主会话里，按需读回。
- **不承诺回执无条件必达。** 派活方已不在、记账失败又重启、重试耗尽等情况会放弃或无法补投；能记的都会留下明确状态，不假装成功。

## 开发

```bash
bun run build         # src/index.ts → index.js，并重建 dist/dsbot.js；宿主包保持 external
bun run build:client  # 重建 dist/client.js（改了 client/ 或构建脚本后要跑）
bun test              # 跑全套测试；改了 src 先 build 再跑
```

## 许可

MIT
