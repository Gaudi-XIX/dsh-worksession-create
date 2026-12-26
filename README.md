# dsh-worksession-create

给 DSH 加四个会话工具的宿主插件：在工作区里派发工作会话、续投、读回与查看派送台账。直接调用宿主会话控制器，不经过界面或云端中转；派出的会话默认跟随宿主全局模型与权限档，停下的会话一律续投同一条、不另开。终态回执落盘必达；终态标记只管回执，不拦续投。

产品原则见同目录 [`PRODUCT.md`](PRODUCT.md)。

## 为什么需要它

DSH 宿主已有会话控制器原语（`ctx.sessionController.create`、`prompt`、`page`、`resolveAgent` 等），但没有把它们开放成一套完整的「派发 → 续投 → 读回 → 收口回执」工具。本插件把这组原语开成四个工具，让一个会话可以在指定工作区派出工作会话、在它停下后继续投喂同一条、读回它说过的话与当前状态，并在它收口时收到一条简短回执。

## 工具

```
create_session(title, prompt, workspace? | folder?, preset?, requires?, permission?, model?, effort?, team_mode?, return_to?)
session_message(sessionId, message)
read_session_transcript(sessionId, last?, full?)
list_dispatched_sessions(limit?, all?, full?)
```

### `create_session`

「不传」表示吃宿主或内置默认；`launch-options.json` 里对应字段非空时以配置文件为准。工具显式参数压过配置文件。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 新会话的名字，显示在会话列表里 |
| `prompt` | 是 | 投进新会话的那段话（排队投放，`mode: 'queue'`） |
| `workspace` | 二选一 | 工作区 id 或它的完整文件夹路径；仅在「接受可变工作区」打开时可用 |
| `folder` | 二选一 | 一个已存在、且落在某个已注册工作区内的文件夹完整路径；仅在「接受可变工作区」打开时可用 |
| `preset` | 否 | agent 预设。默认不传，跟随 `launch-options.json` 的 `preset`；只有用户明确要求改档时才显式传。显式 `default` 直接落 `standard`；其他非空档名先经宿主校验，再按预设守门规则处理；显式 `auto` 按普通档名查表，不等同于缺省 |
| `requires` | 否 | 这一单必须有的能力面：能力标签（`files` / `edit` / `write` / `search` / `bash` / `subagent` / `workflow` / `skill` / `web` / `document` / `cordis` / `plugins`）、包名或档声明里的工具名；缺任何一项整单失败、不建会话 |
| `permission` | 否 | 权限档：`read-only` / `workspace-write` / `danger-full-access` / `auto`。不传时默认 `danger-full-access`（除非配置指定） |
| `model` | 否 | 写成 `provider/model`；不传跟随宿主全局默认（除非配置指定） |
| `effort` | 否 | 推理档位；只在 `model` 显式给出时随 `selectModel` 透传，否则沿用派活会话自己的档位 |
| `team_mode` | 否 | `true` = 建会话后、投提示词前开启宿主 agent-team 模式；宿主没有该能力就归档会话、整单失败 |
| `return_to` | 否 | 回执目标会话 id。只认显式 `session-…`；若运行环境挂载了 `worksession-identity` 身份服务，可交给它解析别名或运行环境内的身份名。省略时回到派单会话 |

`workspace` 与 `folder` 必须且只能给一个；位置是否可由调用方指定由设置里的 `allowVariableWorkspace` 控制。`folder` 必须落在某个已注册工作区内，插件按最长路径前缀（大小写不敏感、按路径边界比较）找到所属工作区，再按它的 `workspaceId` 建会话。

#### 模型

- 不写 `model`：跟随 DSH 宿主全局默认，建后回读实际模型写入台账与回执。
- 显式 `model`：必须写作 `provider/model`（恰好一个斜杠，两边非空），投提示词前调 `selectModel` 钉死；钉死失败不阻断投递，回执带 `modelNote`。
- `effort` 只在钉模型时生效；没给则沿用派活会话自己的档位。

#### agent 预设与能力面

`preset` 默认取自 `launch-options.json`。`auto` 是配置文件的特殊值：`options.preset` 为空，取宿主新建会话的当前默认档，读不到才兜底 `standard`。配置为具体档名时先经宿主校验，不认或损坏整单失败；目标 provider 解析为 `agy` 且该档名不是 `standard`/`default` 时，预设守门会改成 `standard`。配置为 `auto` 时守门不介入。

`requires` 是单次参数，只判预设的声明清单（`agentPresets.readDocument` 返回的插件行），不判新会话启动后的真实工具表。缺项报 `preset-surface-missing` 并列出缺失能力；未知标签报 `requires-unknown`；宿主给不出声明清单也整单失败。MCP 工具挂在 profile 层，不在预设声明面内，不能写进 `requires`。

#### 权限档

档名由宿主判定。`permission` 按工具参数或配置原值生效，插件不改写档名；`read-only` / `workspace-write` 与 `auto` 带审批 `ask`，无人值守时会卡住，因此建会话后把审批策略压成 `never`（`session.append('approval/policy', { policy: 'never' })`）。宿主没有 `commands.execute` 时设不了档，保持不传并在结果里说明。

### 启动选项（launch-options.json）

```
$DSH_HOME/worksession-create/launch-options.json      # 可用 DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS 覆盖
```

首次加载时若文件不存在，会生成一份带整行 `//` 注释的默认模板。字段：

| 字段 | 缺省 | 说明 |
| --- | --- | --- |
| `model` | `""` | 空 = 跟随宿主全局默认；`provider/model` = 每单钉到该模型 |
| `effort` | `""` | 空 = 沿用派活会话档位；只在 `model` 钉死时生效 |
| `permission` | `"danger-full-access"` | 派出会话默认权限档 |
| `preset` | `"auto"` | `"auto"` = 取宿主当前默认档、读不到兜底 `standard`；`"default"` = 直接按 `standard`；其他 = 档名 |
| `team_mode` | `false` | `true` = 每单开启 agent-team 模式 |
| `allowVariableWorkspace` | `false` | 是否接受 `create_session` 显式传 `workspace`/`folder` |
| `workspace` | `""` | 默认工作区（id 或精确路径） |
| `folder` | `""` | 默认文件夹，仅当 `workspace`/`workDir` 为空时生效 |
| `workDir` | `""` | 默认落点目录，优先于 `workspace`/`folder`；同样映射到所属已注册工作区 |

优先级：工具显式参数 > 配置文件 > 内置默认。位置字段定序：显式 `workspace`/`folder` > 配置 `workDir` > `workspace` > `folder`；全空报 `no-placement`。配置写错（未知字段、类型不对、非法 `provider/model` 等）一律 fail-closed，报 `config-invalid` 不建会话。

设置面板在插件详情页（`dist/client.js`）：`GET /worksession-create/launch-options` 读当前值、模板与候选；`POST` 接受 9 个可改字段的可选子集，校验失败 400 不写盘，成功走临时文件 + 原子替换并回读校验。改客户端后需重跑 `bun run build:client`。

### 派送台账

```
$DSH_HOME/worksession-create/dispatched-sessions.jsonl      # 可用 DSH_WORKSESSION_CREATE_LEDGER 覆盖
```

每次 `create_session` 成功追加一行：会话 id、标题、落位、提示词开头、派送时刻、实际下发的 `preset` / `permission` / `approvalPolicy` / `model` / `effort` / `team_mode`，以及派活人的会话 id（`dispatcherSessionId`）与可选的不透明身份引用 `dispatcherRef`。权限档或后续步骤失败的单补写 `failed`。台账写失败不使派送失败，结果带 `ledgerError` 并提示手动记下 session id。

读回与「已读 / 已通知」标记也是追加：`markRead` / `markNotified` 只改内存账槽，攒 600 ms 一拍合并写一行（`DSH_WORKSESSION_CREATE_MARK_FLUSH_MS` 可调，100–5000 ms）。读取按 `sessionId` 后写覆盖先写。台账默认保留最近 100 个会话，超限修剪时保护被回执账引用、仍有欠回执行的记录（见回执账）。

### `session_message`

给已存在的会话插一条消息，不新建会话：

- 宿主报 `running`：`controller.prompt(mode: 'steer')` 插进正在跑的那一轮；
- 宿主报 `idle`：`controller.prompt(mode: 'queue')` 排回它自己接着做，不重灌上下文；终态标记只影响回执，不拦续投；
- 宿主没报状态按还在跑处理，结果标 `targetState: unreported`。

单次投递超时 10 秒。

### `read_session_transcript`

按 id 取回会话最新若干条消息与当前状态。`sessionId` 必填；`last` 范围 1..200、默认 40；`full: true` 取全文。历史读回超时 20 秒。状态优先问宿主（`agent.status`），拿不到才从会话事件推断，两种来源在输出里措辞不同。

### `list_dispatched_sessions`

倒序列出台账里的派送与此刻状态（running / 上一轮已结束 / not started / 读失败）。默认只列本调用方自己派的单子（`dispatcherSessionId` 与调用方会话 id 比对）；`all: true` 看全部；`limit` 范围 1..20；`full: true` 绕过限流读全文。

### 派完自动回执

目标会话正常收尾（`turn/end.reason.kind === 'completed'`）、安静满 120 秒、宿主复核为 `idle`、它自己派出去的活都已停下，且最终答复末尾的标记命中时，插件用 `controller.prompt(mode: 'queue')` 向派活方投一条回执：

| 最终答复末尾的标记 | 回执 |
| --- | --- |
| `[DISPATCH DONE]` | 投，整单完成 |
| `[DISPATCH BLOCKED]` | 投，停住了、要人拍板 |
| 两个都没有 | 不投（中间收工或忘写标记） |

只读最后一条 assistant 消息正文，从后往前第一个非空行必须恰好是标记；大小写敏感。异常收尾（`aborted` / `interrupted` / `error` / `blocked` / `max-tokens` 或认不出的原因）另投结局回执，不进静默窗口、不读正文。还在等自己派出的活就不算收口；派活方已读过终态就不再重投；回执走 `queue`，不打断派活方当前轮次。

回执目标是派活方的当前会话。默认按台账里的 `dispatcherSessionId` 投递；若运行环境提供 `worksession-identity` 身份服务，则由该服务解析 `dispatcherRef`（或台账旧字段、当前会话反查）得到权威目标。

#### 回执落盘与重启补投

回执债务先落盘再投递：`$DSH_HOME/worksession-create/receipt-outbox.json`（`DSH_WORKSESSION_CREATE_OUTBOX` 覆盖路径；`DSH_WORKSESSION_CREATE_OUTBOX_DISABLE=1` 关闭记账）。整份为 `ReceiptEntry[]`，临时文件 + 原子替换写入。条目记 `receiptId`、`sessionId`、`headSeq`、`dispatcherSessionId`、可选的 `dispatcherRef` / `deliveredTo` / `notifiedAt`、`status` 与时间戳。

- `receiptId = <sessionId>@<headSeq>`，第二分量能读到终态消息时是事件序号，否则是收口时刻毫秒。
- 记账点前移到 `turn/end`，不等 120 秒静默窗口；崩溃窗口缩到一次 `page` 读取。
- 重启时 `installDispatchNotify()` 挂完 `session/event` 监听立刻 `reconcile()` 扫盘补投；另有单槽重试定时器。
- 收口状态：`delivered`；`abandoned`（`dispatcher-gone` / `superseded` / `max-attempts` / `record-gone`）；`pending` 不按时间清理。
- 重试退避：30s → 60s → 120s → 300s → 600s，之后固定 600 秒；单条最多 40 次。只清已关闭且超过 24 小时的账。
- 回执账上限 100 条；超限按 `closedAt` 从最旧的收口账开始淘汰，`pending` 不丢。台账修剪丢弃的欠回执行会补 `abandoned (record-gone)` 终态账。
- fail-open：回执账读不出、写不进只记日志，不打断当场投递。

### 宿主启动自检

`installAutoResume(ctx)` 在宿主启动后延迟读盘上的接手指针，把「刚重启过、先读指针」投给指定会话；间隔 6s / 12s / 20s 重试，单次投递上限 10s，幂等判据防重复。`DSH_AUTORESUME_DISABLE` 可关闭；落点跟随 `$DSH_HOME/worksession-create`，可用 `DSH_AUTORESUME_STATE_DIR` 覆盖。

## 防呆

工具调用前由 `tools/pre-execute` 做机械检查，判据分两组：

- **A. 工作对话判据（2026-12-25 定）**：调用方会话出现在本插件台账的**被派目标**一侧（`record.sessionId`）就是工作对话；工作对话内部派生的子代理沿宿主 `subagents.rootOf` 或会话 header 的 `parentSession` 一并算进来。非工作会话（主 Bot 会话、用户会话等）一律不准开后台任务；工作对话照旧。
- **B. 在途判据**：调用方作为派单方名下还有「未收到终态回执（无 `notifiedAt`）且目标仍在 running」的派单时，仍拦短定时器轮询与在途读限流；没有在途派单照旧放行。

| 场景 | 行为 |
| --- | --- |
| 非工作会话：`ops_bash` / `pwsh` / `bash` 带 `run_in_background: true` | 直接拒绝；带 `script_path` 也一样拒 |
| 非工作会话：`terminal_open` / `terminal_send` | 直接拒绝，不做 sleep 文本扫描 |
| 非工作会话：shell 命令含 ≥20 秒的 `sleep` / `Start-Sleep`（含复合命令） | 无条件拒绝，不看有没有在途派单。`script_path` 与 code-mode 内部的等待不扫，属已知残留 |
| 工作对话（台账被派目标及其子代理）：后台任务、终端、前台长等待 | 放行；单件后台活跑完后用 `job_output({wait:true})` 取输出 |
| 有在途派单时，`read_session_transcript` 读同一运行中目标（未 `full: true`） | 10 分钟内只放行第一次；再读被拒，提示结束本轮等回执或 `full: true` 看全文 |
| 有在途派单时，`list_dispatched_sessions`（未 `full: true`） | 10 分钟内只放行第一次；再列被拒 |
| 有在途派单时，`schedule_create` 建 `this_session` 的短定时器（下一次触发 ≤10 分钟或 `FREQ=SECONDLY` / `MINUTELY`） | 拒绝，提示等回执自动到达；`new_once` / `new` 与远期定时器照常 |

拒绝统一为中文提示「工具调用被拦下：<事实>；可以改为：<出路>」。限流状态在内存里，进程重启即清空。守卫自身异常一律放行，不挡无关工具。

## 失败时的行为（fail-closed）

| 情况 | 结果 |
| --- | --- |
| 开关关闭时显式传 `workspace`/`folder` | 报 `workspace-override-disabled`，不建会话 |
| 文件夹不存在 / 不在任何已注册工作区内 | 报错（`folder-outside-workspace` 等），不建会话 |
| 工作区认不出 | 报错，不回落默认工作区 |
| `workspace`/`folder` 都给或都不给、无默认位置 | 报错（`no-placement` 等） |
| `preset` 宿主不认 / 损坏 | 报错，不建会话 |
| `requires` 缺能力（含 MCP 工具名）或标签未知 | 报 `preset-surface-missing` / `requires-unknown`，不建会话 |
| 宿主给不出预设声明清单 | 报错，不建会话 |
| `model` 不是 `provider/model` | 报 `model-invalid`，不建会话 |
| `launch-options.json` 写错或读不出 | 报 `config-invalid`，不建会话 |
| `team_mode: true` 但宿主无该能力或开启失败 | 归档会话，整单报错，补写失败台账 |
| 显式 `model` 钉死失败 | 不阻断投递，回执带 `modelNote` |
| 未传 `model`、回读宿主默认失败 | 不阻断，回执不带 `model` 字段 |
| 显式 `auto` 且宿主名单没有 | 报 `host-missing`，不建会话 |
| 宿主缺所需服务 | 报错并列出缺哪几项 |
| 权限档设不上 / 审批策略写不进 | 归档会话，整单报错 |
| 提示词投递失败 | 归档会话，如实报错 |

插件只 `inject: ['tools']`，其余宿主服务走 `ctx.get()` 宽容路径，所以缺服务时能报出可读错误而不是整棵插件树加载失败。

## 装

推荐以链路方式装进 profile：在 profile 目录的 `package.json` 里把本插件目录加入 `dependencies`（`"dsh-worksession-create": "link:<本插件目录的绝对路径>"`），并把 `dsh-worksession-create` 加进 `dsh.profile.bundles`。装完需重启 DSH。

`cordis.patch.yml` 负责挂载：

```yaml
- insert:
    - id: worksession-create
      name: dsh-worksession-create
```

## 开发

```bash
bun run build         # src/*.ts → index.js；@deepseek-ai/dsh-tools 与 @deepseek-ai/cordis 保持 external
bun run build:client  # 重建 dist/client.js
bun test              # 单元测试 + 构建产物冒烟测试；改了 src 先 build 再跑
```

`@deepseek-ai/dsh-tools` 与 `@deepseek-ai/cordis` 由宿主在加载时提供，不在 profile 的 `node_modules` 里；本仓测试用 `test/stubs/` 下的替身，`tsconfig.json` 的 `paths` 只为本机开发映射过去。

## 边界

- 数据目录默认 `$DSH_HOME/worksession-create`（`DSH_HOME` 缺省 `~/.dsh`）；`DSH_WORKSESSION_CREATE_LEDGER` 只搬台账，`DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS` 只搬配置，`DSH_WORKSESSION_CREATE_OUTBOX` 只搬回执账。
- 代码与文档里不写本机路径；路径运行时由 `$DSH_HOME` 或环境变量算出。
- 派出的提示词走 `queue`，补话在会话还在跑时走 `steer`、停下续投走 `queue`，回执走 `queue`。
- `requires` 判的是预设声明面，不保证运行时工具一定可调用；MCP 工具不在预设声明面内。

## 许可

MIT
