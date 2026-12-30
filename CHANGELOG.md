### 0.21.3 — 2026-12-30

### 产品对齐说明（PRODUCT.md 第 1、3 条）

本版只改对外简介的表达，不加功能、不改运行行为。简介换成「一句钩子 + 支撑卖点」：DSH 极简 Super-Agent 实现、插件零 LLM、工具就是能力；四个会话工具用动作词说明；智能从真实工作流里自发涌现；针对 DSBot 多段长对话的专项优化在简介里点明。工具英文名、实测口径与能力边界留在 README。

### 变更

- **简介 91 字定稿。** `ABOUT.txt`、`package.json` description、README 首段与 GitHub About 同一段文案。

### 验证

`bun test` 521 pass / 0 fail / 2504 expect() calls / 21 files。本版不改代码，`bun run build` 后工作树不变；`npm pack --dry-run` 12 files，包内无本机路径。未在真实宿主做安装 smoke。

# 0.21.2 — 2026-12-30

### 产品对齐说明（PRODUCT.md 第 1、3 条）

本版只改对外简介与 README 开头的表述顺序，不加功能、不改运行行为：简介先讲能做什么与差异，能力缺口与失败模式留在 README 的「失败边界」与「不做什么」两节。

### 变更

- **简介改为正面能力优先。** `package.json` description、`ABOUT.txt`、README 开头与 GitHub About 同一段文案：首句给差异——DSH 里极简的 Super-Agent 实现、插件本身零 LLM（token 与算力全花在消息传递上）、能力从真实工作流生长、入口就是 worksession create；随后给四个工具、工作会话上下文隔离与「干完交回派活者」、回执先落盘再投递、派单对话单轮提醒。简介里不再出现否定式边界声明与提前打预防针的句子。
- **README 开头同改。** 首句换成同一差异句；限制与失败模式改为指向「失败边界」「不做什么」两节。

### 验证

`bun test` 退出码 0，521 pass / 0 fail / 2504 expect() calls / 21 files。本版不改代码，`bun run build` 后工作树不变。`npm pack --dry-run` 12 files，包内无本机路径。未在真实宿主做安装 smoke。

# 0.21.1 — 2026-12-30

> 产品对齐（PRODUCT.md 第 3 条）：只改派单对话单轮超时提醒的文案，把「执行类长活停手交出去」换成「按现场收尾或交棒」；计时、触发时机、对象守门、一轮一次、只 steer、不自动停/取消、不打断工具调用的机制一律未动。

## 变更

- **提醒文案改为收尾策略。** 开头仍是 `[单轮运行超时提醒] 本轮已连续运行超过 N 分钟。`（N 取当次配置）；正文先让执行体看现场：判断、汇报或几步内能安全收尾就直接做完并给出结果；执行、探查、调试、长时间测试这类越做越大的工作不再开新的排查、测试或长命令；做不完如实说没做完、在本轮停下，写简短 handoff（已完成到哪、证据与文件路径、卡在哪、下一步动作和约束），已有工作会话用 `session_message` 续投、没有就用 `create_session` 新建，交完结束本轮；结尾保留「不会自动停止或取消本轮，也不打断正在进行的工具调用」。`src/turn-reminder.ts` 顶部注释、README、PRODUCT、`launch-options.json` 模板注释、设置页提示与 `src/index.ts` 说明同步。
- **机制未变。** 阈值读取与校验、`turn/start` / `turn/end` 计时、仅 DSBot 里 Bot 自己的当前会话、同一轮一次、到点复核（仍是 Bot 当前会话且不在台账目标侧、`running`）、`steer` 单次投递、失败不重试、`unref` 与卸载清理全部照旧；没有新增自动中断、语义分类器或标记门。
- **测试。** 更新文案断言（判断/汇报、几步内能收尾、不再开新排查或长命令、handoff 四要素、`session_message` / `create_session`、不自动停止）并新增固定开头/结尾、分钟数插值、收尾顺序与「不催草率丢活」用例；原有计时、边界、幂等、只发一次、只对 Bot 当前会话、不自动 stop 的用例不变。

## 验证

`bun test` 最终树：退出码 0，**521 pass / 0 fail / 2504 expect() calls / 21 files**（bun 1.3.13；0.21.0 基线 518，本次新增 3 例）。`bun run build`：`index.js` 216,067 B（0.21.0 为 215,429 B），`dist/dsbot.js` 7,196 B 重建后内容不变。测试临时根 `.tmp/` 由用例自身零残留断言（`test/helpers/tmp-root.ts`），跑完为空。未在真实宿主做安装 smoke、未重载插件；证据为假宿主测试与构建产物。


# 0.21.0 — 2026-12-30

> 产品对齐（PRODUCT.md 第 3 条）：本版给完成回执正文引入固定的取材标志，让派单方拿到的回执以结论开头，过程细节留在转录里；不改变完成判定与异常收尾口径。

## 变更

- **完成回执正文按 `[DISPATCH DETAILS]` 切片。** 正常完成回执的正文取该轮最后一条助手正文里第一条独占一行的 `[DISPATCH DETAILS]` 标志行（整行去首尾空白后恰等于该字面量；行内出现或写在代码围栏里不算）**之前**的文本；多条标志第一条生效，标志与其后的过程、改动明细、测试日志不进回执，原文仍在转录里可用 `read_session_transcript` 读回。无标志、或标志之前没有非空内容（标志在最前面/前面只有空白）时，回退为原口径的整段正文；正文为空仍发带会话 id 的机械说明；切片后的正文仍受 12000 字符上限约束，超出照旧截断并附读回提示。异常结局回执（aborted/error/blocked/…）完全不变：仍按首行取可能不完整的输出，正文里出现标志也不特殊处理。
- **该标志不是完成状态门。** 0.20.0 取消终态标记门的事实保留：完成判定仍由宿主状态与 turn 结束决定，`[DISPATCH DONE]` 等旧标记照旧不解析、不剥离、不作为任何动作依据，新标志同样只影响完成回执的正文取材。
- **派发提示自动附最终回复格式要求。** `create_session` 派发时，插件自动在工作会话收到的提示末尾追加一段固定格式要求（单一来源常量 `RECEIPT_FORMAT_NOTE`）：最终回复按「结论与下一步动作在前 → 单独一行 `[DISPATCH DETAILS]` → 过程/细节」组织，并说明回执只取标志前内容。幂等：提示里已带该要求就不重复追加；派单方 `prompt` 原文保持开头不变，台账 `promptHead` 与失败记账仍取原 prompt；续投（`session_message`）不追加；不改权限、工具与会话参数。

## 验证

`bun test` 最终树：退出码 0，**518 pass / 0 fail / 2475 expect() calls / 21 files**（bun 1.3.13）。相对 0.20.2 的 506 例，新增完成回执切片（有标志取前缀、多条取第一条、行内/代码围栏不算、空白行容忍、CRLF/CR/LF、标志前为空与无标志回退全文、切片后 12000 截断提示不变、异常结局分支不变）与派发提示自动附格式要求（含幂等、promptHead 不含格式段）覆盖；0.20.0 的「投递逐字不追加」用例改写为「原 prompt 开头 + 自动格式要求段」。`index.js` 215,429 B 已重建，`dist/dsbot.js` 7,196 B 重建后内容不变。未在真实宿主上做安装 smoke；证据为假宿主测试与构建产物。

# 0.20.2 — 2026-12-30

> 产品对齐（PRODUCT.md 第 1、3、4、5 条）：本版只修 DSH 0.4 工作区目录归属读取，不改变派活、回执、超时提醒与权限边界。工作区目录在 0.4 从记录 `path` 迁到默认环境的 `mainDirectory`；`findOwningWorkspace` 先读旧 `path`，再读 `defaultEnvironmentId` → `registry.environments.mainDirectory(id)`，取不到就按归属不明拒绝，不猜目录，工作区外仍拒。对应第 3 条一单一主、第 4 条不假装成功、第 5 条不叠新层。

## 修复

- **DSH 0.4 工作区归属**：`workspaceDirectoryOf` 兼容旧 `path` 与 0.4 的 `defaultEnvironmentId`/默认环境目录；目录解析失败一律返回空，调用方按 `folder-outside-workspace` 拒绝，不把不明目录猜成工作区。`src/core.ts` 与重建的 `index.js` 同步，对应提交 `6103207`。
- **测试**：新增工作区目录形状和旧/新路径兼容用例；其余派活、回执、原生子代理与超时提醒行为不变。

## 验证

`bun test` 最终树：506 pass / 0 fail / 2428 expect() calls / 21 files（bun 1.3.13）。`index.js` 213,237 B 已重建，`dist/dsbot.js` 未变。未在真实 DSH 0.4 宿主上做安装 smoke 或端到端；证据为假宿主与构建产物测试。

# 0.20.1 — 2026-12-29

修复完成回执门三的一处误判：工作会话结束当前 turn 时，如果它通过 DSH 原生 `subagent` 工具派出的子代理还在运行，不得把它当作做完并投完成回执。四个工具、配置、落盘重试与其余回执门保持不变。

## 根因与修复

- **根因。** 门三（`src/core.ts` 的 `firstBusyChild`）只读本插件台账，只认 `create_session` 派出的子工作会话；`subagent` 工具派出的子代理不在台账里，所以父会话 turn 2 报 `completed`、宿主报 `idle`、三个原生子代理里两个仍在跑时，完成回执照常投出（真实案例 `session-b2a32b0e-1e50-41e5-9c07-740757ecdce6`，父会话 `subagent/catalog` seq 286/289/292）。
- **新判据。** 台账检查之外，用宿主 `subagents.listDescendants(sessionId)` 读该系统会话的整棵原生子代理树（含嵌套子孙），逐个按 `agents.get(id)?.status === 'running'` 判定；任意子孙在跑即 `pending`，不投、不把 outbox 账标 `delivered`/`closed`，等全部停下后的下一次重试才允许投递。
- **失败策略。** 树读不出（抛错、非列表、含 `diagnostic` 分支）或没有 `agents` 服务判不了活跃时保持 `pending` 重试；旧宿主没有 `subagents` 服务时沿用原行为。不用 `sessionController.resolveAgent` 判子代理（它对 `origin: 'subagent'` 的会话会被普通会话路由拒收）。
- **测试与文档。** `test/notify.test.ts` 新增 7 条回归用例；`create_session` 说明、`README.md`、`PRODUCT.md` 与 `package.json` description 的「子派单检查」口径补明含原生子代理树。

## 未在真实宿主里验证

- 未重启、未热重载真实宿主，未做端到端真实会话触发；证据为假宿主测试（`bun test` 全量）与构建产物核对。修复实际生效需用户重载插件或重启宿主后观察。

# 0.20.0 — 2026-12-28

在 0.19.0 的单轮超时提醒之上，0.20.0 取消正常收尾的终态标记门：工作会话正常结束不再需要写任何标记，插件在满足既有静默与复核条件后自动回交该轮最后一条助手正文；异常收尾仍立即发结局回执，读不到或读空的正常收尾也投一条带会话 id 的仅说明回执。四个工具、配置、防呆与回执落盘重试保持不变。

## 宿主兼容基线

- `engines.dsh` 由 `^0.3.0-rc.2` 改为 `^0.3.0-rc.5`：要求 DSH ≥0.3.0-rc.5 且 <0.4.0-0；仍不接受 0.4.0-rc.1 或任何 0.4.x，低于 0.3.0-rc.5 的宿主不在声明范围内。
- 版本保持 `0.20.0`。宿主兼容基线对齐本身不改运行时逻辑：只调整 `package.json` 的 `engines.dsh` 并同步 `README.md` 的现行兼容要求，依赖、工具入参、配置字段与数据目录均未变。

## 回执：正常收尾不再要求终态标记

- **派送提示词原样投出。** `create_session` 不再向 `prompt` 追加回执要求或终态标记要求，工具说明与帮助也不再要求写 `[DISPATCH DONE]`、`[DISPATCH BLOCKED]` 等标记；工作会话在普通正文里说清结果、卡点或要派单方决定的事即可。
- **正常 completed 自动回交。** 仍需过既有门：安静满 120 秒、宿主复核为 `idle`、它派出的子会话都已停下、回执未被读过也未被新一轮取代、台账归属与派单方目标可解析。满足后自动回交该轮最后一条有文本的助手消息原文（最多 12000 字符，超出截断并附读回指引）。
- **完成回执不带状态标记。** 首行为 `[Dispatch receipt · <title>] · session <sessionId> · ended <时间> (turn N, reason: completed)`；正文里旧会话写的 `[DISPATCH DONE]`、`[DISPATCH BLOCKED]`、`[NEEDS USER]` 原样送达，插件不解析也不据此改变动作。
- **读不到或读空正文仍会回执。** 正常收尾但读不到正文或正文为空时，仍投一条含会话 id 的仅说明回执（说明已正常结束但正文不可读或为空），并按既有退避重试，直到投成或明确放弃；不再把这种情况记作废。
- **异常结局回执保留。** `aborted`、`interrupted`、`error`、`blocked`、`max-tokens` 以及缺失或认不出的结束原因，仍不等静默、不要求标记，当场投 `[DISPATCH ENDED: <kind>]`；读不到正文也不丢结局。异常首行说明为 `This dispatch did not finish: ...`，不再说「没有写标记就不算做」。

## 只回交最新一轮

- 新一轮 `turn/start` 到达时，上一轮尚未投出的完成回执立即作废（`abandoned (superseded)`），静默计时清零，只交最新一轮。
- 投递前会核对轮次先后：已有更晚的轮次开始或结束时，旧账不再投出；已投出或已放弃的账不会因旧定时器触发而重投；重启后对账同样只补投仍然有效的待投回执。
- 同一轮不会重复投递；已收口的旧账不会阻止新一轮重新记账，即使新一轮末尾消息序号未变。

## 旧台账兼容

- 回执账不再写 `mark` 字段；旧账里带 `mark`、`no-mark`、`unreadable`、`not-completed` 的记录照常读取、不损坏、无需手改。
- `no-mark`、`unreadable`、`not-completed` 只用于理解旧账，新回执不再产生这几种值；旧标记只作为正文内容，不决定回执动作。

## 保持不变

- 派单方目标解析（含可选 DSBot 身份行与 `return_to`）、台账归属、幂等与去重、静默 120 秒、`idle` 复核、无运行中子会话、已读免推、先落盘再投递、退避重试（30→60→120→300→600 秒，之后每 600 秒；单条最多 40 次）、单轮超时提醒、防呆、四个工具的参数与设置页字段均未变。派活方已不在、被更新结局顶掉、重试耗尽等情况仍记明确放弃原因，不冒充送达。

## 验证与边界

- `bun test`（最终树）：退出码 0，**492 pass / 0 fail / 2360 expect() calls / 21 files**（bun 1.3.13）。相对 0.19.0 的 502 例，删去只测旧标记门的用例，改写并新增无标记自动回交、仅说明回执、新一轮作废旧账、异常结局等覆盖；`turnTimeoutMinutes`、防呆、四工具参数与 UI 配置快照测试保持通过。
- 未在真实宿主里重启、热重载或做端到端真实会话触发；证据为假宿主与构建产物的自动化测试、源码与构建产物核对。0.19.0 提醒与 0.20.0 自动回交的实际生效，需用户重载插件或重启宿主后观察。

# 0.19.0 — 2026-12-27

在 0.18.0 的四个会话工具、回执、启动自检与防呆之上，0.19.0 新增「派单对话单轮运行超时提醒」：DSBot 里 Bot 自己的当前会话一轮连续运行超过阈值时，只经宿主会话通道以 `steer` 插一句提醒，提醒停手、把执行类长活交给工作对话；不自动停、不取消、不改权限、不打断工具调用、不额外调用模型。阈值默认 5 分钟，可在插件设置与 `launch-options.json` 中调整；只对 Bot 自己的当前会话生效，不盯工作会话、工作会话的子代理或普通用户会话。

## 新增：派单对话单轮运行超时提醒

- **只认 Bot 自己的当前会话。** 触发对象只认 DSBot 状态里 Bot 当前的会话，不认旧的分段记录、工作会话、工作会话的子代理或普通用户会话，也不写死 Bot 名称或数量；某个 Bot 当前会话若同时是本插件台账里的工作会话，同样不提醒。未启用可选 DSBot 身份行、没有 DSBot 状态或状态读不出时，提醒静默不触发，其余功能照常。
- **按一轮墙钟计时，同一轮只提醒一次。** 收到 `turn/start` 开始计时，重复的同一轮开始不重置；到点只提醒一次，`turn/end` 立即清除计时，下一轮重新计满阈值。阈值在每轮开始时读取，设置改动从下一轮生效。只挂一次性计时器，不轮询、不常驻扫描、不写状态账、不额外调用模型。
- **到点先复核再提醒。** 到点会再确认仍是 Bot 当前会话、不在派送台账目标侧，并只读确认该会话此刻仍为 `running`；已切走、已入账为工作会话、报 `idle`、状态认不出、查询失败或取不到时都不投，不把 idle 会话叫醒。身份、台账或状态确认失败时宁可不提醒并记一行日志。
- **只插一句提醒，不替用户停手。** 确认运行中后，经宿主会话通道以 `steer` 把这句普通消息插到该会话的下一步（当前 step 与工具跑完后由原会话读到）；不取消、不停止、不归档、不改权限、不结束本轮、不打断工具调用，也不调用任何模型或摘要服务。宿主拒收、抛错或能力缺失时只记一行日志，同一轮不重试、不重复插话，下一轮照常计时。
- **提醒文案（`N` 为当次阈值）**：`[单轮运行超时提醒] 本轮已连续运行超过 N 分钟。派单对话只做判断，不跑长活；如果这是执行类长活，请停手，把它交给工作对话（用 create_session 派发，或用 session_message 续投已有工作会话），不要在本轮继续执行。这只是提醒：不会自动停止或取消本轮，也不打断正在进行的工具调用。`
- **卸载与重启。** 插件卸载或热重载时清除该实例的所有计时器并中止在途提醒。计时只在内存：宿主重启或崩溃后，正在跑的那一轮不补提醒，也不落盘；重启后新的轮次照常计时。
- **边界。** 配置读不出或 JSON 损坏时不排计时器、不抛错，只记一行日志。阈值按收到 `turn/start` 的时刻起算，事件分发可能有毫秒级延迟。`turn/end` 先到会同步取消；但宿主提醒入口只在开始时检查取消信号，若本轮收尾恰好发生在提醒已进入、尚未真正插入之间，极端竞态下提醒可能落到刚 `idle` 的 Bot 上，由宿主按原会话起一个新 turn（内容仍只是这条提醒，宿主会照常跑一次模型）。只有会发出 `turn/start` / `turn/end` 的普通会话会被看到。

## 配置、设置与兼容

- **新增可改字段 `turnTimeoutMinutes`。** 单位分钟，内置默认 `5`；设置页新增数字框「单轮超时提醒（分钟）」，提示写明：仅对 Bot 自己的当前会话生效；同一轮只提醒一次，下一轮重新计时；只 `steer` 插一句提醒，不自动停、不取消、不改权限、不打断工具调用；填 `0` 或留空关闭；改动从下一轮生效。设置快照为 11 行（10 个可改字段加只读标题）。
- **取值与校验。** 接受非负有限数（可小数）或空串 `""`；`0`、空串、纯空白都表示关闭；上限 `35791` 分钟。旧配置缺该字段按默认 `5` 读取；非空字符串（如 `"5"`）、负数、`null`、布尔等错误类型报 `config-invalid`。表单提交的字符串由插件归一为数字或空串后再校验；非法值返回 400，不写入配置。
- **旧配置与回显。** 首次生成的 `launch-options.json` 模板带 `"turnTimeoutMinutes": 5` 与说明注释；旧文件缺该键时不自动迁写，保存其它字段也不补键，回读仍按默认 5。第一次在旧文件上保存该字段时会整份重排（界面提示注释可能丢失），这是既有配置写回方式的边界。回显：显式 `0` 显示 `0`，缺省或未改显示 `5`，留空保存后显示空。
- **面板与产品边界。** 插件详情页设置表单、客户端输入与随包客户端同步支持该字段；工具入参与既有字段不变，`deadlineMinutes` 仍是已移除的未知字段，不恢复旧 deadline watch。`PRODUCT.md` 与 `README.md` 的「不做什么」同步明确：不盯工作会话、不自动升级或催办工作派单；提醒是一次性计时器加一句 `steer` 提醒的有限动作，不是常驻轮询。
- **兼容与升级。** 版本升至 `0.19.0`；旧配置不需要迁移，已有四个工具、回执、台账、防呆与设置页其他字段保持兼容；安装或升级后由用户重载插件或重启宿主加载新代码。

## 验证与边界

- `bun test`：**502 pass / 0 fail / 2306 expect() calls / 21 files**（bun 1.3.13）。新增 `test/turn-reminder.test.ts` 23 例，覆盖默认与自定义阈值、`0`/空关闭、下一轮现读新阈值、同一轮只提醒一次、`turn/end` 清除、仅 Bot 当前会话触发、到点 `running` 复核、只 `steer` 不改权限不取消、宿主抛错同轮不重试、坏配置 fail-open、卸载清理与重启丢计时等；配置、面板、客户端、身份解析与插件测试同步通过。
- 未在真实宿主里重启或热重载验证端到端触发；证据为假宿主与构建产物的自动化测试、源码核对。是否生效需用户在合适时机重载插件或重启宿主后观察。

# 0.18.0 — 2026-12-27

DSH 里的极简个人 Agent 种子。`dsh-worksession-create` 0.18.0 是这一新定位下的首次发布：它给已经会对话的 DSH 会话四个会话工具——`create_session` 派发、`session_message` 续投、`read_session_transcript` 读回、`list_dispatched_sessions` 看台账；工作收尾时由回执机制送回结局（异常收尾立即发结局回执；正常收尾须带终态标记并通过静默、`idle`、子派单检查，已读免推；回执尽力送达，可能因放弃原因无法补投），不是第五个工具。插件不预装组织、角色、人格、记忆、日程或工作流；路由、分工与工作习惯由 AI 在真实使用里自己长出来。它不是多 Agent 工厂、角色框架或工作流模板，也不要求 DSBot，不是官方文章里完整 Super-agent 的实现。产品原则以同目录 [PRODUCT.md](PRODUCT.md) 为准。

## 产品对齐（PRODUCT.md 第 1–5 条）

1. **它是 DSH 里的极简个人 Agent。** 只把最原始的几个动作交给已经会对话的 AI：把一件活派出去、给这件活补话、读回它做到哪、收下它的结局。为此给四个会话工具：`create_session` 派发、`session_message` 续投、`read_session_transcript` 读回、`list_dispatched_sessions` 看台账；收下结局由回执机制承担：异常收尾立即发结局回执；正常收尾须带终态标记并通过静默、`idle`、子派单检查，已读免推；回执尽力送达，可能因放弃原因无法补投。回执不是第五个工具。派发、续投与回执直接走宿主 `sessionController`，不经过另一个聊天界面或云端中转；插件不新增模型、不另起独立服务或代理进程，工作会话由宿主会话控制器直接创建。普通 DSH 会话装上它之后，对话的那一层自然成为顶层：什么时候自己答、什么时候把活交出去、怎么拆分、是否追问、如何验收与回复，由 AI 在真实使用里自己形成；派出去的每个工作会话上下文隔离、专注自己的任务，把结论送回派活者。插件不写死「路由角色模板」，也不要求 AI 必须只做 Router；结构由 AI 长出来，并受宿主工具与权限边界约束。`DSBot` 身份解析只是同包可选行，不是产品前提；没有 DSBot 的 DSH 也能完整使用。边界：回执只认本插件台账里派出去的会话；派活方已不在、被同一单更新的结局顶掉、重试耗尽等情况记 `abandoned` 并留原因，不冒充送达。
2. **不预装组织，也不规定对话层该做什么。** 插件不内置人格、记忆、日程、规划、审批、工作流或团队角色，不写死路由层、工作层、角色、分工规则或工作流；这些若有需要，由宿主已有的工具、技能、日程与插件按需组合。对话层能做什么、不能做什么，由宿主已有的工具、权限与 AI 自己的判断长出，插件不再多管一层。`requires` 只核对最终生效预设的声明清单，不替 AI 决定该派给谁、怎么分工，也不保证新会话启动后的真实工具表。防呆只做机械边界：后台任务只给本插件台账里的工作会话及其子代理，在途派单期间对读回、列表与短定时器限流，守卫自身出错一律放行；它不规定对话层的角色或工作流。DSBot 身份行只负责把回执目标解析到该 Bot 此刻的会话，核心不依赖它。`create_session` 的随包工具说明只保留参数事实、能力说明与自动回执要求，不再内置「主控会话」角色、派单前自问、交清单给主控或「先别提交」等派单流程指令。
3. **一单一主，有始有终。** 谁派的活由谁收口，结论回到派活的人手里：默认回给调用它的会话，给了 `return_to` 就是解析后的目标；`return_to` 同时写进台账 `dispatcherSessionId`，完成回执与异常结局回执都投给同一个目标。`list_dispatched_sessions` 默认只列本调用方自己派的单，`all: true` 才看全量。结局分两路：正常收尾且最终答复带终态标记的走完成回执——这一轮正常结束、安静满 120 秒、宿主复核为 `idle`、它自己派的活都已停下、末条助手正文的最后一个非空行是 `[DISPATCH DONE]` 或 `[DISPATCH BLOCKED]`（`[NEEDS USER]` 为旧版兼容别名）；异常收尾（`aborted`、`interrupted`、`error`、`blocked`、`max-tokens` 及认不出的原因）不等静默窗口，当场记结局账并投 `[DISPATCH ENDED: <kind>]`，不要求终态标记。欠着的回执先落盘再投递，重启后补投，失败按 30 → 60 → 120 → 300 → 600 秒退避、之后每 600 秒一次，单条最多 40 次。终态标记只管回执、不拦续投：宿主报 `idle` 的会话用 `session_message` 以 `queue` 排回同一条继续做，不另开、不重放历史。**到期不再由插件自动催办**：本版删掉 deadline watch 与进度问询/扫描，过期与否由用户自己看、手动处理也算结局。边界：没有终态标记就没有完成回执，当场记废 `no-mark`；读不到正文记 `unreadable`；回执不是无条件必达，放弃的账都留明确状态与原因。
4. **不许假装成功，无人在场也成立。** 条件不成立就不建会话，直接给可读错误：缺标题或提示词、位置不成立、`launch-options.json` 写错、预设未知或损坏、`requires` 对不上声明面、模型写法不对、缺权限或审批前置服务（如 `commands.execute`、approval、名单明确无 `auto`）、`return_to` 解析不出、宿主缺必需服务，都在建会话之前拦住。权限档按参数或配置的原值下发，不再悄悄把 `read-only` / `workspace-write` 改写成全权限；`read-only`、`workspace-write` 与 `auto` 在投提示词前把审批策略压成 `never`，让无人应答时的拒绝直接终结，同时仍守用户所在环境的审批与权限规矩（`auto` 下宿主仍逐次审查工具调用）。会话已建之后才失败的步骤（包括宿主对 `/permission` 或 `approval/policy` 的实际写入失败），能归档就归档并把失败写进台账，归档失败也照实说会话可能还在列表里；提示词投递失败归档并报 `prompt-failed`，不写成功台账；台账写不进不使派发失败，但结果带 `ledgerError`；模型没钉上不阻断投递，但带 `modelNote` 说明可能落回宿主默认。回执只认 `pending` / `delivered` / `abandoned` 三种事实状态，没投出去绝不写成已送达。读回状态优先用宿主直报值，拿不到才从事件推断且措辞不同。默认选择不靠人盯：不传 `preset` 就跟随 `launch-options.json`，配置默认 `auto` 取宿主当前默认档、没设才兜底 `standard`；点名具体档且目标解析为 `agy` 时，守门自动改 `standard`，避免在 `agy` 上落进没有可用工具的档。权限档省略且配置保留内置默认时，有 `commands.execute` 就请求 `danger-full-access`，没有则沿用宿主默认并在 `permissionNote` 写明；显式或非默认配置要的档在宿主缺 `commands.execute` 时建会话前整单失败；宿主实际设档失败按上句归档并尝试写 `failed` 台账。不能在场上等的结果交给事件与盘：异常收尾当场投结局回执，欠着的回执跨重启补投；启用可选 DSBot 身份行时，回执跟到派单 Bot 此刻的会话，旧会话还能解析就兜底投一次且不静默结清。工具说明与回显按实际行为写：`full: true` 只绕过在途限流，不改变返回内容或条数；`session_message` 只在宿主报 `running` 时说已插队，`idle` 如实说已排队，状态未知就只说未知；agy 覆盖预设时 `presetNote` 不再把配置来源说成本次显式传入；回执与 README 的读回指针只说读回原文并明说单条最多显示前 2000 字符及总长度，不承诺能拿到超长消息的完整内容。边界：插件不替被派会话自动续跑或重派，`session_message` 要调用方显式发起；不自动催办过期任务，过期由用户自己看。
5. **只提供种子，不叠新层，开销接近零。** 新能力先用宿主已有的工具、技能、日程与插件组合出来，不为方便内置记忆、人格或流程层。插件不做后台轮询、常驻扫描，也不再把「派出去多久没动静」做成固定节拍的自查：本版移除每 30 分钟一次的进度问询/扫描及其阈值文件、状态账和客户端进度设置，移除插件自管的 deadline watch；保留的后台动作限于明确事件触发的机械动作与按需单拍维护：`turn/end` 时记账与投递、盘上仍有未完成回执时的有限退避重试（单槽、定时器 `unref`）、台账读/通知标记的合并落盘与按需修剪（默认 600 毫秒单拍、可调 100–5000 毫秒、`unref`；有标记入队、冷启动首次追加或台账已越顶时才挂，到点合并落盘、读缓存/建槽，必要时修剪，不是常驻轮询）、宿主启动自检的有限三次尝试，以及工具调用前的同步防呆检查。防呆挂在 `tools/pre-execute` 上，每次调用现算，不新造存储、不另起台账、不加轮询。热路径也降了机械开销：台账与回执账按文件 stat 键缓存，文件没变不再重读整份、重解析；`markRead` / `markNotified` 合并在内存里按窗口（默认 600 毫秒，可调 100–5000 毫秒）追加落盘，`appendDispatch` 不再同步做全量修剪，改由维护节拍按需修剪。边界：有未完成回执时，实现会保留单槽退避重试定时器；这是实现为回执补投保留的有界后台动作，PRODUCT 第 5 条未逐字列出这条例外。硬杀或在一个落盘窗口内退出，最多丢该窗口内尚未落盘的已读/已通知标记，重启后可能补投一条已投过的完成回执（at-least-once），不改变任何投递方向。


## 改名与定位：单包两行，DSBot 身份成为可选行

本版是 `dsh-worksession-create` 作为「DSH 里的极简个人 Agent 种子」的首次发布，版本号从 `0.18.0` 起。前身 `dsbot-session-create` 停在 `0.17.0`、不再随本版更新；后续更新只在新包发布。

- **包与入口全部换名。** `package.json` 的 `name` 为 `dsh-worksession-create`、`version` 为 `0.18.0`；`repository` 指回 `Gaudi-XIX/dsh-worksession-create`，新增 `homepage` / `bugs`；`description` 与 `ABOUT.txt` 改成以「DSH 里的极简个人 Agent 种子」开头，再列四个会话工具（派发、续投、读回、看台账）、回执机制送回结局（异常收尾立即发；正常收尾须带终态标记并通过静默、`idle`、子派单检查，已读免推；尽力送达，可能无法补投）与真实边界：不预装组织、人格、记忆、日程或工作流，不是完整 Super-agent 的实现；不绑定 DSBot，DSBot 身份解析只是同包可选行。插件导出名、日志前缀、客户端模块名与 locale id 统一为 `dsh-worksession-create`；表单项 id 前缀同改。HTTP 路由由 `/session-create/launch-options` 改为 `/worksession-create/launch-options`（GET 读快照、POST 写回），旧路径不再注册。旧 HTML 配置页在 0.16.0 已从旧包移除、v0.17.0 时已不存在，本包不恢复；配置入口只有插件详情页的客户端表单与这条路由。
- **随包挂载两行，核心与身份解析同包。** `cordis.patch.yml` 声明核心行 `worksession-create`（name `dsh-worksession-create`）与可选身份行 `dsbot-identity`（name `dsh-worksession-create/dsbot`）。身份行在插件页可单独开关，`package.json` 的 `exports` 增加 `./dsbot`、`./dsbot/locale/*`、`./locale/*`，`files` 纳入 `dist/dsbot.js`、`locale` 与 `CHANGELOG.md`；`bun run build` 同时重建 `index.js` 与 `dist/dsbot.js`（外部依赖仍由宿主提供），`bun run build:client` 重建 `dist/client.js`。`locale/zh.json`、`locale/en.json` 与 `locale/dsbot/{zh,en}.json` 提供核心与身份行的标题、说明；身份行在插件列表里有自己的详情位，只说明挂载条件与关闭后的退化路径，不显示通用启动参数表单。
- **核心不再依赖 DSBot。** 核心不 import 身份适配代码、不读 Bot 状态、不默认挂载身份服务；它只定义并惰性 `ctx.get('worksession-identity')` 一个三方法接口：`resolveReturnTarget`、`resolveDispatchingBot`、`resolveReceiptTarget`，并在包根导出服务名常量与 `WorksessionIdentity` / `ReceiptTarget` / `DispatchRecord` 类型供适配行取用。没有身份服务时：`return_to` 只认 `session-…` 字面，其它报 `unknown-return-target`；回执按台账 `dispatcherSessionId` 投，`legacyReceiptTarget` 标为非权威、不认 Bot。
- **可选身份行只在 DSBot 在场时挂载。** 它只读 `$DSH_HOME/bot/state.json`（`DSH_BOT_STATE_PATH` 可覆盖），要求 JSON 里有对象形态的 `bots` 表；文件不存在、读不出、坏 JSON、形状不对，或这一行被关掉，都不挂载、不报错，核心只走不依赖 DSBot 的路径。它不写状态文件。
- **启用身份行后的回执目标。** `return_to` 可写 Bot 的 id、名称、角色、别名或当前会话 id（大小写不敏感）：命中 Bot 且有当前会话就解析到该会话；命中 Bot 但此刻没有当前会话就退回 Bot 的 id（不报错，但通常不是有效会话，回执可能记 `abandoned (dispatcher-gone)`）；显式 `session-…` 仍照收；完全没命中且不是 `session-` 开头报 `unknown-return-target`，不建会话。派单时若能认出目标所属 Bot，台账写不透明的 `dispatcherRef`（不再由核心写 `dispatcherBotId`）；适配行读身份时同时认新账的 `dispatcherRef` 与老账的 `dispatcherBotId`。回执投递按 Bot 身份解析：台账记着 `dispatcherRef`（或老账 `dispatcherBotId`）时，只查该 Bot 此刻的会话——命中即权威目标；Bot 已不存在或此刻没有会话时，直接退回台账 id 作非权威目标，再由投递路径按 `returnTo` 重新解析兜底。台账没记 Bot 引用时，才按台账 id 反查该 Bot 当前会话，或反查 `segments[]` 唯一命中，都不中退回台账 id（非权威旧路径）。只有恰为 Bot 当前会话的目标算权威并结清；Bot 已知但目标非权威时，旧会话还能解析就投一次并记 `deliveredTo` / `ghostDeliveredAt`，不写 `notifiedAt`、账仍 `pending`；Bot 已不在或没有当前会话时，先试旧会话兜底，旧会话也不在再按 `returnTo` 重解析，仍不行记 `abandoned (dispatcher-gone)`。
- **数据落点与变量整体换前缀。** 默认数据目录由 `$DSH_HOME/bot/session-create` 改为 `$DSH_HOME/worksession-create`（`DSH_HOME` 缺省 `~/.dsh`）；启动配置、派送台账、回执账、启动自检指针与确认记录的默认落点都随它走。环境变量 `DSH_SESSION_CREATE_LAUNCH_OPTIONS`、`DSH_SESSION_CREATE_LEDGER`、`DSH_SESSION_CREATE_OUTBOX`、`DSH_SESSION_CREATE_OUTBOX_DISABLE` 分别改为 `DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS`、`DSH_WORKSESSION_CREATE_LEDGER`、`DSH_WORKSESSION_CREATE_OUTBOX`、`DSH_WORKSESSION_CREATE_OUTBOX_DISABLE`；标记合并落盘窗口的环境变量 `DSH_WORKSESSION_CREATE_MARK_FLUSH_MS` 为本版新增（v0.17.0 没有对应旧变量）。`DSH_HOME`、`DSH_AUTORESUME_DISABLE`、`DSH_AUTORESUME_STATE_DIR`、`DSH_BOT_STATE_PATH` 名字不变；Bot 状态仍在 `$DSH_HOME/bot/state.json`，不随插件数据搬家。
- **旧名、旧目录、旧变量不设兼容回退。** 新包不读旧环境变量名，也不读旧数据目录；没有自动迁移脚本随包执行。从 `dsbot-session-create` 升上来的部署要重新安装新包、在新目录重新生成或手工迁入 `launch-options.json`、需要保留的历史台账/回执账/接手指针要自行搬运并检查旧内容（见「移除 deadline watch 与进度问询/扫描」里的 `deadlineMinutes` 注意项）；旧数据目录不会被新包修改或删除。
- **兼容要求写入包元数据。** `engines.dsh` 首次写入 `^0.3.0-rc.2`；`peerDependencies` 仍为 `@deepseek-ai/cordis` 与 `@deepseek-ai/dsh-tools`，由宿主加载时提供。README 给出标准安装命令 `npx @deepseek-ai/dsh plugin --profile <你的 profile> add dsh-worksession-create`（npm 新包发布后可用），并保留本地 `link:` 开发方式。
- **本版顺带修的两个接线问题。** 防呆读 `sessionController` 时，真实 cordis 上下文对未 `inject` 的属性直接访问会抛错；改为先走 `ctx.get('sessionController')`，使在途限流在真宿主里能按实际 `running` 状态判定。客户端行配置槽位键改用 `cordis.patch.yml` 声明的行 id：行位为 `dsh-worksession-create#worksession-create`，不再是包名拼自己。

## 配置、设置表单与落位

**配置字段最终为 9 个可改项**：`model`、`effort`、`permission`、`preset`、`team_mode`、`allowVariableWorkspace`、`workspace`、`folder`、`workDir`；设置页另有只读 `title` 行，不进配置。相比 v0.17.0 的 8 个字段：新增 `workDir`、`allowVariableWorkspace`，移除 `deadlineMinutes`。缺新字段的旧配置仍可读（可选字符串/布尔各自回落），但若还带着 `deadlineMinutes`，新包把它当未知字段，整单 `config-invalid`、不建会话。模板首生成仍读宿主当时默认的 `model` / `effort` / `permission` / `team_mode`，`preset` 恒为 `auto`；新增两个字段的初值恒为空串与 `false`；生成后 JSON 是唯一事实源。

- **新增 `workDir`（工作会话落点目录）。** 只进 `launch-options.json` 与设置表单（文本输入，非空必须是已存在目录），不是 `create_session` 参数。位置定序改为：显式 `workspace` / `folder` ＞ 配置 `workDir` ＞ 配置 `workspace` ＞ 配置 `folder`；只要调用方显式给了任一位置，就整段不看配置位置。`workDir` 非空但目录不存在报 `folder-missing`；不在任何已注册工作区内报 `folder-outside-workspace`；两种情况都不建会话。
- **新增开关 `allowVariableWorkspace`（默认 `false`）。** 关闭时调用方显式传 `workspace` 或 `folder` 一律报 `workspace-override-disabled`、不建会话，只能使用配置里的默认落点（配置的默认位置照常可用）；打开时允许显式传，但 `folder` 仍必须按下一节映射到所属已注册工作区。设置页用开关编辑，保存按布尔校验。
- **`folder` / `workDir` 不再生成未分组会话。** v0.17.0 的 `folder` 直接当 `cwd` 建未分组会话；现在 `folder`、配置 `folder` 与 `workDir` 走同一条落位：先验目录存在，再在 `workspaceRegistry.list()` 里按最长路径前缀找所属工作区（大小写不敏感、统一分隔符、按路径边界比较，相邻前缀目录不会误命中），命中后以该工作区的 `workspaceId` 建会话；没有工作区包含它、或命中的工作区没有 id，都报 `folder-outside-workspace`。
- **`workspace` 落位真正挂入工作区。** `workspace`（id 或精确路径）解析成功后改为交 `workspaceId` 给宿主 `sessionController.create`，会话真正进入工作区项目列表，不再只借工作区路径当 `cwd`；解析不出或命中工作区没有 id 报 `workspace-unknown`，不回落默认工作区。`workspaceId` 与 `cwd` 互斥由宿主保证。
- **权限档按原值生效，不再改写。** 删除 `guardRestrictivePermission` 与 `DSBOT_ALLOW_RESTRICTIVE_PERMISSION` 整条口径；`read-only`、`workspace-write` 原样下发给宿主 `/permission`，不再被改写成 `danger-full-access`，结果、台账与失败行里的 `permissionOverriddenFrom` 随之删除。优先级：非空 `permission` 参数 ＞ `launch-options.json` 里的非内置默认值 ＞ 内置默认 `danger-full-access`。
- **权限档的缺省、`auto` 与审批策略。** 参数省略且配置仍是内置默认 `danger-full-access` 时：宿主有 `commands.execute` 就请求 `danger-full-access` 并在结果带 `permissionNote`；没有就什么都不设、沿用宿主默认，`permissionNote` 如实说明「省略且配置保留内置默认、宿主没有 commands.execute」。非空参数（哪怕值也是 `danger-full-access`）或配置为非默认档、而宿主没有 `commands.execute`：建会话前报 `host-missing`。`auto` 还要求宿主 approval 服务存在，否则 `host-missing`；宿主权限名单可读且不含 `auto` 时 `host-missing`，名单读不到则交给宿主 `/permission` 判定。`read-only`、`workspace-write`、`auto` 在建会话后、投提示词前通过 `session.append('approval/policy', { policy: 'never' })` 把审批策略压成 `never`（`auto` 下宿主仍逐次审查工具调用，拒绝即终结）；受限档在派单前还会探派活会话的 `session.append`，缺失就 `host-missing` 不建会话。设档或写审批策略失败：归档会话、整单报错、尝试补写 `failed` 台账。其他档不动审批策略。插件没有回读权限事件，结果与台账记录的是请求值，实际生效以宿主会话记录为准。
- **预设默认不手传，选档语义交回调用方与配置。** 删除 `create_session` 工具说明与设置表单里写死的「要动 DSH 本身选 `cordis`、不要选 `standard`」判据；工具描述改为「默认不传 `preset`，跟随 `launch-options.json`；只有用户明确要求改档才显式传」，并异步读宿主 `agentPresets.list()` 把此刻可用档的 id、名称、说明列进描述；标了 `broken` 的档剔除并单独点名为不可选；宿主没暴露清单、返回空或读失败时退回不含具体档名的通用文案，注册本身不受影响。
- **`preset` 的取值口径。** 不传：配置 `auto` 每次派单取宿主 `agentPresets.defaultId`，宿主没设才兜底 `standard`，宿主默认档未知或损坏整单失败；配置 `default` 直接落 `standard`；配置具体档名先经宿主校验，未知报 `preset-unknown`、损坏报 `preset-broken`。工具显式非空档名压过配置：`default` 落 `standard`；其它档名先校验；显式 `auto` 按普通档名查表，通常 `preset-unknown`；空串或纯空白等同没传。`requires` 仍只核对最终档的声明清单，不保证新会话运行时的真实工具表。
- **agy 守门与 `presetNote`。** 只有工具或配置点名了具体档（非 `standard` / `default`），且本单目标 provider 解析为 `agy` 时，才把有效档强制改 `standard`，并在结果/台账记 `presetOverriddenFrom` 为原档。目标 provider 优先看显式或配置的 `model`，否则看派单会话当前模型（给了 `return_to` 时是解析后的回执目标会话）。配置为 `auto` 时守门不介入：若宿主默认档不是 `standard` 而目标会是 `agy`，要显式传 `standard` 或把配置写成具体档名。最终落座仍记 `standard`；`presetNote` 的档位依据见「工具说明与回执口径修正」第 4 条。
- **设置表单修正宿主默认提示。** `preset` 的提示改读宿主 `agentPresets.defaultId`，不再把模板哨兵 `auto` 当宿主当前默认档展示；`permission`、`team_mode` 读不到宿主真实默认时显示「未读到宿主默认」，不再拿模板回落的内置值冒充。仅改表单提示，不改预设解析、派单行为或磁盘配置。表单实际布局含 9 个可改字段与只读 `title`，保存仍走整字段校验、原子写回读；`workDir` / `folder` 非空须为已存在目录。

## 回执与落盘重试

回执的主体契约沿用 v0.17.0：完成回执四道门（正常收尾、安静 120 秒后复核 `idle`、被派会话自己的子派单都已停、终态标记）、异常结局当场投 `[DISPATCH ENDED: <kind>]`、先写盘再投递、重试与补投都只针对回执账上的 `pending`。本版在这条链上的变化与边界如下。

- **回执身份字段通用化。** 新写入的台账行与回执账用不透明 `dispatcherRef` 记派单目标所属 Bot；`returnTo` 记 `return_to` 的解析结果（Bot 名或原值）。旧账里的 `dispatcherBotId` 不再由核心产生，但可选身份行仍读它，老账配新包照旧能解析。没有身份行时回执只按 `dispatcherSessionId` 投。
- **回执账读走缓存，写后校验装槽。** `readOutbox` 命中 stat 键缓存时直接返回上次解析结果（浅拷贝，调用方改不到缓存），不再整份 `JSON.parse`；坏 JSON、非数组仍抛错，单条坏记录丢弃；文件不存在仍是空账。`writeOutbox` 仍用临时文件 + 原子替换，写后按字节数校验才装槽；读改写继续按路径串行。
- **`markNotified` 改成合并落盘。** 完成回执投出（或按「已读免推」跳过）后的 `notifiedAt` 与读回的 `lastReadSeq` / `lastReadAt` 一样先改内存账槽、进合并队列，默认 600 毫秒一拍追加落盘（`DSH_WORKSESSION_CREATE_MARK_FLUSH_MS` 覆盖，夹在 100–5000 毫秒，定时器 `unref`）。同进程随后的读与去重立刻看得到新值；跨进程或重启后依赖落盘的那一份。硬杀或窗口内退出最多丢一个窗口的标记，后果只是重启后可能补投一条已经投过的完成回执（at-least-once），不会把没投的记成已投。
- **回执账的保留、淘汰与放弃原因不变。** 状态三种：`pending` 不按时间清理、不参与淘汰；`delivered` / `abandoned` 保留 24 小时；总量上限 100，超出从最旧的已收口账丢起。退避 30 → 60 → 120 → 300 → 600 秒后固定每 600 秒，单条最多 40 次；放弃原因含 `dispatcher-gone`、`superseded`、`max-attempts`、`record-gone`、`no-mark`、`unreadable`（`not-completed` 是旧账专用，不再新增）。关闭落盘用 `DSH_WORKSESSION_CREATE_OUTBOX_DISABLE=1`：关掉后进程内照旧尝试，但不做退避重试，重启不补投。
- **回执去重键的第二分量是混合单位。** `receiptId` 形如 `<sessionId>@<terminalKey>`：能读到终态助手回复的完成账与无标记记废账，第二分量取该条消息的事件序号 `reply.seq`；读不到正文的记废（`unreadable`）与异常收尾的结局账取收口时刻 `endTime`（毫秒）。`headSeq` 字段在 `abandoned` 记废账与结局账上分别是该序号或收口时刻，不再一律当消息序号用。
- **与 deadline watch 的切割。** 回执账里不再新增、也不再处理 `kind: 'deadline'` 待办；对账与重试只筛 `kindOf(entry) === 'receipt'` 的 `pending`（缺 `kind` 的老账按回执解释）。回执账的退避定时器只为未完成回执而存在。若手工把旧版含 `kind: 'deadline'` 待办的回执账搬进新目录，新包不会投递或重试这些条目，对账只筛回执；但它们仍按 `pending` 保留、占着总量，而且 `closeEntry` 按 `sessionId` 收口全部 `pending` 条目不区分 `kind`，同一会话后来有新回执收口时可能顺带把旧 deadline 条目改成 `delivered` / `abandoned`；需要的话由迁移方清理。

## 台账、读回与热路径

- **台账落点与字段。** 默认 `$DSH_HOME/worksession-create/dispatched-sessions.jsonl`，`DSH_WORKSESSION_CREATE_LEDGER` 可整体改路径。每次成功派送追加一行：会话 id、标题、落位、派送时刻、原提示词开头 200 字、本次有值的选项（`preset` / `permission` / `approvalPolicy` / `model` / `effort` / `team_mode`）、回执目标 `dispatcherSessionId`、可选的 `dispatcherRef`、`returnTo`、预设被 agy 覆盖时的 `presetOverriddenFrom`；权限不再有 `permissionOverriddenFrom`。会话已建但权限或 `team_mode` 失败时归档并尝试补写带 `failed` 的台账行；提示词投递失败归档、不写台账。读回追加 `lastReadSeq` / `lastReadAt`，完成回执送达或按已读免推跳过后追加 `notifiedAt`，结局回执不写它。
- **读与修剪口径不变的部分。** 同一 `sessionId` 以后写覆盖先写、按 `dispatchedAt` 升序返回；坏行跳过；文件不存在当空账，存在却读不出报 `ledger-unreadable`，不伪装成「还没派送过」。去重后超过 100 个会话时整份原子重写为最新 100 个；回执账仍引用的会话保留；为保住至少 5 条已通知时长样本（`dispatchedAt` + `notifiedAt`，旧注释仍叫 deadline 样本）可多留几条；被剪掉且未记 `notifiedAt`、有派单方且非自派的单，向回执账补一条 `abandoned (record-gone)`（关掉落盘时除外）。
- **热路径：台账读缓存与标记合并写。** 新增 `src/file-cache.ts`，台账与回执账共用；键取 bigint stat 的 `dev`、`ino`、`size`、`mtimeNs`、`ctimeNs` 五项全等才算命中，槽上限 64，解析抛错或返回 undefined 不装槽，命中返回 `records.slice()` / `entries.slice()`。外部追加、整份原子重写、同尺寸原地改写通常都能被键检出；零间隔背靠背写可能落在同一时间戳刻度，同尺寸原地改写存在同 tick 漏检的已知极端边界。落盘装槽还要通过字节数校验，防外部写者插在写与 stat 之间。`appendDispatch` 追加后就地更新账槽并按字节增量校验，不再同步 `trimLedger`；`markRead` / `markNotified` 只改内存槽并进每台账一份的合并队列。维护节拍（默认 600 毫秒，`DSH_WORKSESSION_CREATE_MARK_FLUSH_MS` 夹 100–5000）先落标记、再保证槽存在、最后仅当去重会话数超过 100 才修剪；`flushLedgerWrites()` 供显式冲盘，`trimLedger` 会先冲待写标记再重写，避免把已剪掉的会话又追加回来；重写后按新 inode 重新装槽。边界：`ino` 恒 0 或时间戳只有秒级分辨率的文件系统上缓存键会退化到只靠 `size` 等剩余字段；同 tick 极端边界与标记落盘的窗口丢失见上文与上一节。`scripts/probe-hotpath.ts` 随仓保留，可复跑热路径性能脚本。
- **`read_session_transcript`。** `sessionId` 必填，`last` 夹在 1..200、默认 40；只取真人输入与助手正文，单条最多显示前 2000 字符，超出截断并标总长；状态优先用宿主直报并写明来自宿主，拿不到才从事件推断且措辞不同；历史读取超时 20 秒，台账读不出不挡读会话但带 `ledgerError`；对台账里的单追加已读位置。`full: true` **只**绕过在途限流，不改变返回条数或截断。
- **`list_dispatched_sessions`。** 倒序、`limit` 夹在 1..20、默认 5；默认只列本调用方派的单，`all: true` 列全量；每条只读状态与已读位置，不改台账、不拉正文；台账读不出直接报原因。`full: true` **只**绕过在途列表限流，不改变返回内容。
- **`session_message` 的结构化结果与回显。** 行为沿用：`running` 用 `steer` 插进在跑的那一轮，`idle` 用 `queue` 排回同一条会话，未报或认出不了的状态按在跑处理用 `steer`；未知会话 id 拒绝，宿主回 `false` 或抛错如实报，单次投递上限 10 秒。本版把结果改成如实带出 `mode`（`steer` / `queue`）与 `targetState`（`running` / `idle` / `unreported`），回显按实际模式说人话，详见「工具说明与回执口径修正」第 2 条。

## 防呆：工作对话判据与在途限流

整套防呆为本版新增，挂在宿主 `tools/pre-execute` 上，只在被列出的工具调用前做机械检查：`ops_bash` / `pwsh` / `bash`、`terminal_open` / `terminal_send`、`schedule_create`、`read_session_transcript`、`list_dispatched_sessions`；其它工具不碰。没有调用方会话上下文无法归属时放行；守卫自身抛错一律放行，不挡无关调用。拒绝提示统一为中文「工具调用被拦下：<事实>；可以改为：<出路>」，并说明命令/调用没有执行。防呆不读 DSBot 状态文件，也不新增后台轮询、定时器或存储；它只读本插件派送台账与宿主会话此刻的状态。

**A 组：后台任务只给工作会话。** 「工作对话」只看本插件台账：调用方会话出现在某条派送的被派目标一侧（`sessionId`）就算；它派生的子代理也算——先沿宿主 `subagents.rootOf` 追到子代理树根，没命中再沿 `origin: 'subagent'` 的 `parentSession` 链往上找（最多 32 层、防环）。其它都是非工作会话：主会话、用户会话，以及它们派生的子代理。普通 fork 没有 `origin: 'subagent'`，不算工作对话派生。

| 场景 | 行为 |
| --- | --- |
| 非工作会话：shell 带 `run_in_background: true`（含带 `script_path`） | 直接拒绝，命令没有执行 |
| 非工作会话：`terminal_open` / `terminal_send` | 直接拒绝，不做 sleep 文本扫描 |
| 非工作会话：shell `command` 含单个 ≥20 秒的 `sleep` / `Start-Sleep`（含复合命令） | 无条件拒绝，不看有没有在途派单 |
| 非工作会话：前台短命令、短等待 | 放行 |
| 工作对话（台账目标及其子代理）：后台任务、终端、前台长等待 | 放行；工作对话自己还有在途派单时也照常放行，后台活跑完用 `job_output({ wait: true })` 取输出 |

边界：`script_path` 内部、code-mode 内部、变量时长与 `timeout` 包装的等待不在命令文本里，不扫、放行；台账读不出或为空时不认定工作对话，A 组按非工作会话处理。

**B 组：在途派单期间少轮询。** 「在途」指调用方作为 `dispatcherSessionId` 的派单里，还有没记 `notifiedAt`、且目标此刻被宿主报为 `running` 的。结局回执不写 `notifiedAt`，所以异常收尾后目标若仍 `running`，仍算在途。

- `list_dispatched_sessions`（非 `full: true`）：存在在途派单时，同一调用方 10 分钟内只放行第一次；再列被拒，提示等回执自动到达。
- `read_session_transcript`（非 `full: true`）：读一个仍在运行、尚未回执的台账目标时，同一调用方对同一目标 10 分钟内只放行第一次；再读被拒。目标已停、完成回执已处理（记了 `notifiedAt`）或不在台账则放行；这一条不要求调用方还有别的在途派单。
- `schedule_create`：有在途派单时，短定时器被拒——`target` 为 `new` / `new_once` 除外；其余按 `rrule` 判：`DTSTART` 不晚于当前时刻 +10 分钟（过去的时间也算），或 `FREQ` 为 `SECONDLY` / `MINUTELY`，命中即拒。没有 `DTSTART` 的非高频规则、以及 `DTSTART` 在 10 分钟之后的照常。
- `full: true` 只绕过读与列表的这两条限流，不改变返回内容、条数或截断；要更多内容读用更大的 `last`（1..200），列表用 `limit`（1..20）或 `all: true`。限流窗口状态在内存里，进程重启即清空；被拒的那次不刷新窗口。

防呆读 `sessionController` 时先走 `ctx.get('sessionController')`，避免真实 cordis 上下文对未声明属性抛错后把在跑目标误判成不在跑；工作对话判据只看本插件台账，不要求 DSBot 在场。

## 移除 deadline watch 与进度问询/扫描

v0.17.0 带插件自管的 deadline watch 与周期进度问询/扫描；本版将这些功能连同配置、状态账与客户端设置移除，只保留回执投递与有限退避重试。对应功能已不在代码路径里。

- **deadline watch 不再存在。** `create_session` 不再接受 `deadlineMinutes`，结果不再给 deadline 建议值或缺省说明；插件不再为派单建 watch、不再到期 ping 派活方、不再写 `kind: 'deadline'` 待办或做升级投递。`launch-options.json` 的 `deadlineMinutes` 不再被识别（旧配置带着它会被判未知字段 `config-invalid`）；设置页不再有对应数字框。把「到点催办」交给用户自己的日程或人工查看：过期与否由用户自己看，插件不自动轮询升级。
- **进度问询/扫描不再存在。** 删除 `src/progress-inquiry.ts` 及整套运行时、`progress-config.json` 阈值读取、`progress-inquiry.json` 状态账写入；不再有每 30 分钟的自查，不再向空闲无终态会话投探询、不再给长时间无新事件的派单投标记、不再发分档汇总；客户端不再有进度阈值表单与相关字段。旧目录里的这两个文件不会被读取或写入。
- **PRODUCT.md 按新定位重写。** 五条为：它是 DSH 里的极简个人 Agent；不预装组织，也不规定对话层该做什么；一单一主，有始有终；不许假装成功，无人在场也成立；只提供种子，不叠新层，开销接近零。README、`ABOUT.txt`、`package.json` 的 `description` 与本文件同步按新定位重写；旧「给通用 DSH 加四个会话工具的宿主插件」总定位退出开头，DSBot 身份行降为同包可选能力的事实说明。

## 文档与工具说明

- **README 整篇重写。** 旧 DSBot 专用叙述、deadline 与进度章节、旧包名与旧路径删去；本版按新 PRODUCT 整篇重写为「DSH 里的极简个人 Agent 种子」：开篇定位、最小种子、思想参照与边界（DSH 官方 Super-agent 文章、Pi 极简 harness、DSH 一切皆插件）、四个工具与自动回执、启动配置与设置页、完成回执与结局回执、落盘与重试、台账、启动自检、防呆、可选 DSBot 身份行、数据落点与环境变量、安装与设置、失败边界、不做什么、开发与许可。安装段补标准 npm 安装命令并保留本地 `link:` 开发方式。
- **工具说明随行为改。** `create_session` 的预设默认口径、动态可用档清单、`permission`、`return_to`、`effort`、`team_mode`、`model` 说明按实现重写；`session_message` 的说明与参数说明改为按宿主状态区分 `steer` / `queue` / 未报状态，并提示投递后结束回合等回执；`read_session_transcript` 只在需要正文或用户点名时读，`full` 说明改为只绕过限流；`list_dispatched_sessions` 的 `full` 同步；限流拒绝提示同口径。
- **`create_session` 工具说明去掉预置派单流程与角色。** 随包工具说明只保留参数事实、能力说明与自动回执要求，不再内置「主控会话」角色、派单前自问、交清单给主控或「先别提交」等派单流程指令；源码与构建产物同步。
- **产品与包文案。** `PRODUCT.md` 按新定位重写为五条（见「产品对齐」）；`ABOUT.txt`、`package.json` 的 `description` 与 README 整篇按「DSH 里的极简个人 Agent 种子」重写，旧「给通用 DSH 加四个会话工具的宿主插件」总定位退出开头；DSBot 身份行降为同包可选能力的事实说明；四个会话工具与回执机制的关系按真实实现写清，收下结局不配给看台账工具。

## 工具说明与回执口径修正

本版修正了以下五处工具说明、回显与依据句，使其与已经成立的行为一致；不改派发路由、回执判定、读回上限或预设落座值。

1. **`full: true` 只绕过在途限流。** `read_session_transcript` 与 `list_dispatched_sessions` 的工具说明、`full` 参数 schema、两条限流拒绝提示统一改为：`full: true` 只绕过在途读/列表限流，不改变返回条数、截断或列表内容；要更多内容，读用更大的 `last`（1..200），列表用 `limit`（1..20）或 `all: true`。工具说明、构建产物文案与限流提示已同步。
2. **`session_message` 按实际投递模式与宿主报告状态如实回显。** `MessageResult` 新增 `mode: 'steer' | 'queue'`，`targetState` 扩为 `'running' | 'idle' | 'unreported'`：宿主报 `running` 才用 `steer` 并回显 Steered；宿主报 `idle` 用 `queue` 排回同一条 idle 会话，回显已排队、同一条会话继续、未重放历史，不再说 Steered；宿主未报或报出认不出的状态时用 `steer`、`targetState` 标 `unreported`，回显只说宿主没报状态、无法确定此刻是 running 还是 idle、宿主已受理但不证明被哪一轮读到或已读，不冒充 `idle`，也删掉「本应另开会话」的旧建议。工具说明与 `message` 参数说明同步。
3. **`create_session` 工具说明按当前实现重写 `permission`、`return_to` 等说明。** `permission`：非空参数 ＞ 非默认配置 ＞ 内置默认 `danger-full-access`；参数与配置都给不出非默认档时，有 `commands.execute` 就请求全权限，没有则走宿主默认并带 `permissionNote`；非空参数（哪怕值为全权限）或非默认配置遇宿无 `commands.execute` 报 `host-missing`；`read-only`、`workspace-write`、`auto` 压审批策略为 `never`，`auto` 还要宿主 approval 服务、名单明确无 `auto` 时 `host-missing`；结果与台账记请求值，宿主会话记录才是实际生效的凭据。`return_to`：完成回执与结局回执都投给它；启用可选身份行时接 Bot 身份；未知目标报 `unknown-return-target`，命中 Bot 但无当前会话回退 Bot id；同时成为台账 `dispatcherSessionId`、effort 回退与 agy 判据所看的目标会话，并在认出所属 Bot 时记不透明 `dispatcherRef`。`effort` 只在模型被钉住时生效、`team_mode` 失败归档并尝试写 `failed` 台账等说明同批对齐。`permissionNote` 的旧句（「只在给了 permission 时才选档」）改为如实说「省略且配置保留内置默认」。工具说明与构建产物文案已同步。
4. **agy 覆盖预设时 `presetNote` 保留真实来源。** 此前覆盖即把来源强制记成 `tool`，配置点名的档会被说成「本次调用显式传入」。现在保留选档时的真实来源：配置来源的覆盖句是「agy 会话强制 standard（原档 <档名> 已覆盖；依据：launch-options.json 的 preset）」，工具显式来源的是「……依据：本次调用显式传入」。最终落座 `standard` 与台账 `presetOverriddenFrom` 原档记录都不变；非覆盖场景的 `presetNote` 不变。两种来源的覆盖句各自保留真实依据。
5. **回执与 README 的读回指针改成真实能做到的说明。** 读回工具单条最多显示前 2000 字符并标出该条总长度，不能取回超长消息的完整内容。完成回执超过 12000 字符的截断提示、异常结局两类 nextSteps（`blocked` 与非 `blocked`）、`conclusionLine` 末尾、README 的读回上限与回执说明统一改为：用 `read_session_transcript` 读回该会话的原文，并明说单条最多显示前 2000 字符并标出总长度。回执正文 12000 字符上限、读回单条超过 2000 字符截断并标总长的行为与上限都没改。`conclusionLine` 改为导出；当前完成回执主路径仍走 `receiptText` 的正文/截断分支，不改变行为。

## 实测读数与发布包

- `bun test`：472 pass / 0 fail / 2006 expect() calls / 20 files。
- `bun run build`（bun 1.3.13）：成功重建 `index.js` 193,186 字节（sha256 `45242f9909df9d5ab4594597893b853cf52d88f41e48e52183811bd00454cc20`）；`dist/dsbot.js` 6,526 字节（sha256 `aaa458efdc95c6cff6ba93a138c0d33cebaebdaae51460be04c6332d34679745`）；`dist/client.js` 14,558 字节（sha256 `5cd64f9b56ce6c84f79be92875b4cf149c084fa6b3ffab69f7a2403cd9a6504e`）。
- `npm pack --dry-run`：通过。打包大小 89,707 字节，解包后 308,419 字节，随包 11 个文件：`package.json`、`README.md`、`CHANGELOG.md`、`index.js`、`dist/dsbot.js`、`dist/client.js`、`cordis.patch.yml`、`locale/{zh,en}.json`、`locale/dsbot/{zh,en}.json`；无本机绝对路径、无 `.tmp`、测试或多余文件。

## 关于本文件

本文件从 `0.18.0` 起记；`0.17.0` 及更早的变更见前身包 `dsbot-session-create` 的历史。日期用东八区，版本号与 `package.json` 一致。
