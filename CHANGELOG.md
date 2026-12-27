# 0.20.0 — 2026-12-28

按已过独立只读审查 r2【通过】的方案正本（`D:\DSBOT\docs\20261228-work-session-return-protocol-plan.md` §二、§二.1–§二.2、§五.1）落地「工作会话零标记、正常收尾自动回交」。本版只改本仓代码、测试、文档与构建产物；未动规则层、配套技能引用、能力库 state.json，未重启宿主，未 push/publish。

## 宿主兼容基线

- `engines.dsh` 由 `^0.3.0-rc.2` 改为 `^0.3.0-rc.5`，即要求 DSH ≥0.3.0-rc.5 且 <0.4.0-0；仍 <0.4.0-0，不覆盖 0.4.0-rc.1。
- `package.json` 只动 `engines.dsh`，版本保持 0.20.0，本次对齐随 0.20.0 一并发布。`README.md` 现行兼容要求同步改为 `^0.3.0-rc.5` 并写明上述范围。
- 不改运行时逻辑：`src/`、`index.js`、`dist/` 运行时产物无改动（最终树重建逐字节一致、`git diff --name-only` 无运行时产物变化，读数见下）；本次只改 `package.json` 的 `engines.dsh` 与文档。

## 回执：取消正常收尾的终态标记门

- **派送不再追加任何要求段。** `create_session` 的 `prompt` 逐字原样投出；删除 `TERMINAL_MARK_INSTRUCTION`、`withTerminalMarkInstruction`、`TERMINAL_MARKS`、`terminalMarkOf`。工具描述与帮助不再要求任何终态标记，README/PRODUCT/package.json description/ABOUT.txt 同批改为无标记自动回交口径。
- **正常 completed 自动回交。** 仍要过既有门：安静满 120 秒、宿主复核 `idle`、它派出的子会话无 busy、已读免推（`lastReadSeq >= 终态 headSeq`）、台账归属、派单方目标解析、幂等、落盘与退避重试。满足后首行格式改为 `[Dispatch receipt · <title>] · session <sessionId> · ended <时间> (turn N, reason: completed)`，不带模型写的状态标记；正文就是该轮最后一条 assistant 原文（最多 12000 字符，超出截断并附读回指引），插件不解析也不去除正文里的旧标记，旧会话写的 `[DISPATCH DONE]`/`[DISPATCH BLOCKED]`/`[NEEDS USER]` 原样送达，不作为动作依据。
- **读不到或读空正文仍投仅说明回执。** `capture` 不再把正常收尾记成 `abandoned (no-mark)` 或 `abandoned (unreadable)`，一律落 `pending`；可读时 `headSeq` 与 receiptId 用末条 assistant 的 `seq`，读不到/为空时沿用 `captureEnding` 先例以 `endTime` 作 `headSeq` 与去重键。`deliver` 读不到正文时投一条含会话 id 的机械说明（正常结束但正文不可读或为空），暂读不到按既有退避再试，投成或重试耗尽等明确收口时结清。
- **异常结局回执保留。** `aborted`/`interrupted`/`error`/`blocked`/`max-tokens`/缺失或未知 reason 仍当场记结局账并投 `[DISPATCH ENDED: <kind>]`，不等静默、不等标记；读不到正文不丢结局，能读到半成品时旧标记也只当正文原样带出。异常首行说明改为 `This dispatch did not finish: ...`（删掉旧的「没有写标记就不算做」句）。

## 时序硬约束：新一轮作废旧待投回执

- `turn/start` 同步清内存静默定时器与该会话旧 `pending` receipt 账（标 `abandoned (superseded)`），不新增持久字段或定时器。
- `deliver` 与 `reconcile` 投递前用账上 `turn`、`endTime` 对照宿主事件页：出现更晚的 `turn/start`/`turn/end`（更新轮在跑或已另记结束轮）时旧账关闭不投；盘上同会话已有更晚 `endTime` 的待投账时旧账也关闭；已收口（delivered/abandoned）的账不会因旧定时器被强行触发而重投。
- 正常 `capture` 遇到同一 receiptId 的旧账已收口（如上一轮在 turn/start 被标 superseded、新一轮末尾消息序号未变）时，丢掉已收口的同 id 旧条目再写新一轮 `pending`，不会把新一轮欠账误并入旧账。

## 台账（outbox）旧记录兼容

- `ReceiptEntry.mark` 改为可选，新回执不写 `mark`；旧盘上带 `mark`／`no-mark`／`unreadable`／`not-completed` 的记录照常读取、不损坏、不需手改账；新代码不据旧标记改变动作。`no-mark`、`unreadable`、`not-completed` 保留在类型与旧账中，只用于读历史，不再新增。

## 保持不变

- 台账归属、派单方目标解析（含 DSBot 身份行/`return_to`）、幂等与去重、静默 120 秒、`idle` 复核、无 busy 子会话、已读免推、回执落盘与退避重试（30→60→120→300→600 秒，之后每 600 秒；单条最多 40 次）、`turnTimeoutMinutes` 超时提醒、防呆、四工具参数与 UI 配置快照均不动。

## 测试与实测读数

- `bun test`（最终树复跑）：退出码 0，**492 pass / 0 fail / 2360 expect() calls / 21 files**（bun 1.3.13），`.tmp` 零残留。相对 0.19.0 的 502 例：删去只测旧标记门的用例，改写并新增 §5.1 必测（无标记普通正文原样回交、旧标记原文送达不作依据、读不到/为空落 pending 仅说明回执并可重试结清、运行中无 turn/end 不投、静默期内开新一轮旧账 superseded+清定时器、开新一轮后立即重启 reconcile 不补发旧轮、deliver/reconcile 事件页核对关闭旧账、异常各 reason 不等静默不等标记、已读免推/派单方消失/子会话忙/重启恢复/同一轮不重投等既有覆盖保留）；`turnTimeoutMinutes`、防呆、四工具参数与 UI 配置快照测试全部保持通过。
- `bun run build`（bun 1.3.13）：重建 `index.js` **206,602 字节**（sha256 `2609f8b56f7f2dbf4f733361dddf72da36f088ca27ab5ace6b63cb93988b2b09`）、`dist/dsbot.js` **7,196 字节**（sha256 `4303618a5ab933093d1f948a062f881135b7ddbe511b878aebf3302e6fa3bd94`，入口未变故哈希同 0.19.0）。
- `bun run build:client`：重建 `dist/client.js` **14,681 字节**（sha256 `31e706d19b4a3e97d1e9434d08b7018bf1f946df58ab97f529d9617629ac65e8`，客户端未改故与 0.19.0 相同）。
- `npm pack --dry-run --json`：退出码 0，未生成 `.tgz`。`filename` `dsh-worksession-create-0.20.0.tgz`，`entryCount` 11，打包大小 **104,366 字节**，解包后 **350,907 字节**；随包 11 个文件：`package.json`、`README.md`、`CHANGELOG.md`、`index.js`、`dist/dsbot.js`、`dist/client.js`、`cordis.patch.yml`、`locale/{zh,en}.json`、`locale/dsbot/{zh,en}.json`，无本机绝对路径、无 `.tmp`、测试或多余文件。`CHANGELOG.md` 自身随包，写入本行会改变打包结果：打包大小已迭代到与本行数字一致；`shasum`／`integrity` 对含本文件的整个 tarball 计算、无法自指写回，记录在 DSBOT 发布说明中。
- **最终树兼容基线核对。** `bun run build`（bun 1.3.13）退出码 0：重建 `index.js`、`dist/dsbot.js` 与上方读数逐字节一致（206,602 字节 / sha256 `2609f8b56f7f2dbf4f733361dddf72da36f088ca27ab5ace6b63cb93988b2b09`；7,196 字节 / sha256 `4303618a5ab933093d1f948a062f881135b7ddbe511b878aebf3302e6fa3bd94`）；`bun run build:client` 退出码 0：`dist/client.js` 仍为 14,681 字节 / sha256 `31e706d19b4a3e97d1e9434d08b7018bf1f946df58ab97f529d9617629ac65e8`；`git diff --name-only` 无运行时产物变化。三份产物均不含 `engines`、`rc.2`、`rc.5` 字面量，本次只动 `package.json` 的 `engines.dsh` 与文档，`src/`、测试与运行时行为不变。
- 未验证项：未在真实宿主里重启/热重载或做端到端真实会话触发（本轮禁止重启宿主；当前宿主仍运行 0.19.0 旧插件）。证据为假宿主/构建产物自动化测试与源码、构建哈希核对；生效需用户按既定链路重载插件或重启宿主后观察。

# 0.19.0 — 2026-12-27

在 0.18.0 的四个会话工具、回执、启动自检与防呆之上，新增「派单对话单轮运行超时提醒」：DSBot 里 Bot 自己的当前会话一轮连续运行超过阈值时，只通过宿主会话通道以 `steer` 插一句提醒，提醒停手、把执行类长活交给工作对话；不自动停、不取消、不改权限、不打断工具调用、不额外调用模型。阈值默认 5 分钟，加进现有插件设置表单与 `launch-options.json`；只盯 Bot 自己的当前会话，不盯工作会话、工作会话的子代理与普通用户会话。旧配置缺新字段按默认 5 读；`0` 或留空关闭。全部改动仍在同一仓，未 push、未打 tag、未 publish，未重启宿主。

## 新增：派单对话单轮运行超时提醒

- **对象只认 Bot 自己的当前会话。** 可选 DSBot 身份行 `worksession-identity` 新增 `isCurrentBotSession(sessionId)`：只查状态文件 `bots[*].sessionId`，不认旧 `segments[]`、工作会话、工作会话的子代理或普通用户会话；不写死 Bot 名称或数量（任意数量 Bot 各管各的）。单轮提醒沿用这份身份服务，核心不直接读 Bot 状态、不新建第二套身份。若某个 Bot 当前会话同时出现在本插件派送台账的目标侧，也按工作对话排除。没有安装/启用身份行、没有 DSBot 状态或状态读不出时，提醒静默不触发，其余功能照常；`WorksessionIdentity` 的新方法为可选，旧适配器没有它按 false 处理。
- **按一轮墙钟计时，同一轮只提醒一次。** 收到 `turn/start` 时记开始，到点触发；重复的同一轮 `turn/start` 不重置计时、不另排。每个在跑的合格 Bot 会话只挂一个一次性 `unref` 计时器；`turn/end` 立即清除计时器并中止在途的提醒等待，下一轮 `turn/start` 重新计满阈值。阈值在每次 `turn/start` 现读配置，UI 改动从下一轮生效。不轮询、不常驻扫描、不写状态账、不额外调用模型。
- **到点复核。** 触发前再核一次「仍是 Bot 当前会话」且「不在派送台账目标侧」；Bot 当前会话已切走或该会话已入账为工作会话就不投。再用宿主只读的 `sessionController.resolveAgent(sessionId)` 确认目标此刻 `status === 'running'`：报 `idle`、认不出的状态、取不到或查询抛错都不投——宿主 `prompt(mode: 'steer')` 对 idle 会话会开新 turn，提醒不叫醒 idle 会话。派送台账读不出、身份/状态确认失败时宁可不提醒并记一行日志。身份判定前先查缓存过的派送台账，工作会话不必读 Bot 状态文件。
- **动作只有只读确认 + `controller.prompt(mode: 'steer')`。** 先 `resolveAgent` 确认 `running`，再走现有宿主会话入口，传 `{ requestId: randomUUID(), sessionId, mode: 'steer', content: [{ type: 'text', text }] }` 与 `AbortSignal.timeout(10_000)`（宿主只在入口检查该 signal，不保证入口后 10 秒内返回）；成功按宿主真实契约返回 `{ accepted: true }`，拒收/失败一律抛错。不调用 `cancel` / `stop` / 归档、不写权限、不结束本轮、不打断正在进行的工具调用，也不调用任何 LLM 或摘要服务。宿主把 steer 放到 `next-step`：当前 step 与工具跑完后，原会话在下个 step 读到这句普通消息；插件没有另起模型调用。宿主抛错、到点报非 `running` 或没有 `sessionController.prompt` 时只记一行日志，同一轮不重试、不重复插话；下一轮照常计时。
- **提醒文案（`N` 取当次阈值，不在文案里写死默认值）。** `[单轮运行超时提醒] 本轮已连续运行超过 N 分钟。派单对话只做判断，不跑长活；如果这是执行类长活，请停手，把它交给工作对话（用 create_session 派发，或用 session_message 续投已有工作会话），不要在本轮继续执行。这只是提醒：不会自动停止或取消本轮，也不打断正在进行的工具调用。`
- **fiber 清理可回退。** 监听器挂在 Cordis `ctx.on('session/event')`（fiber 卸载自动摘），另用 `ctx.effect`（标签 `dsh-worksession-create: turn timeout reminder`）登记清理：插件卸载/热重载时摘监听器、清空该实例所有计时器、中止在途提醒请求；返回句柄的 `dispose()` 做同一件事，无 `effect` 的极简 ctx 也能显式清理；重复调用幂等。
- **失败与边界。** 配置读不出或坏 JSON：提醒路径记一行日志、不排计时器、不抛。计时只在内存：宿主重启（含硬杀、崩溃）后正在跑的那一轮不补提醒，也不为它落盘或轮询；重启后新的 `turn/start` 照常计时。阈值按收到 `turn/start` 的时刻起算，事件分发有毫秒级延迟。`turn/end` 先到会同步取消，`fire` 在等待台账/状态后还会再查取消；但宿主 `prompt` 只在入口检查 `signal`，入口之后不再中止——若本轮收尾恰好发生在 `prompt` 已进入、`agent.steer` 尚未执行之间，极端微任务竞态下提醒可能落到刚 `idle` 的 Bot 上，由宿主按原会话起一个新 turn（内容仍只是这条提醒，宿主会照常跑一次模型）。这是 `prompt(mode: 'steer')` 通道本身的窄边界，插件用「到点前查 `running` + 再查取消 + 入口 signal」把窗口压到最小，但无法彻底消除。只有会发 `turn/start` / `turn/end` 的普通会话会被看到。

## 配置、设置表单与兼容

- **新增第 10 个可改字段 `turnTimeoutMinutes`。** 单位分钟，内置默认 `5`，不从宿主抄；设置表单新增数字框，标签「单轮超时提醒（分钟）」，快照字段为 11 行（10 个可改字段 + 只读 `title`；0.18.0 时是 9 可改 + title，共 10 行）。表单 hint 写明：仅对 Bot 自己的当前会话生效（工作会话、子代理、普通用户会话不提醒）；同一轮连续运行超过阈值只提醒一次，下一轮重新计时；只 steer 插一句提醒，不自动停、不取消、不改权限、不打断工具调用；填 `0` 或留空＝关闭；改动从下一轮开始生效。
- **取值与校验。** `turnTimeoutMinutes` 接受非负有限数（可小数）或空串 `""`；`0`、空串、纯空白都表示关闭；超过 `35791` 分钟（`setTimeout` 的 2^31-1 ms 上限）拒绝。旧配置缺该字段按 `5` 读；非空字符串（如 `"5"`）、负数、`null`、布尔等错类型一律 `config-invalid`。表单数字框的 `onChange` 交出字符串，由 POST 分支归一：空/纯空白→`""`，数字字符串→number，再交 `validateLaunchConfig` 统一验范围；JSON 调用方也可直接给 number。非法值 400 且一个字节都不写。
- **模板与回写。** 首次生成的 `launch-options.json` 模板带 `"turnTimeoutMinutes": 5` 与整行注释，说明单位、默认 5、同一轮一次/下一轮重计、只 steer 不自动停、`0` 或留空关闭、改动从下一轮生效。旧文件缺该键时不迁写；只保存其它字段时不补键，回读仍按默认 5 校验通过。第一次在旧文件上保存 `turnTimeoutMinutes` 时会因没有唯一命中行走整份重排并返回 `reordered: true`（界面提示注释可能丢失），这是既有 `rewriteFields` 的边界。GET 回显：显式 0 显示 `0`，缺省/未改显示 `5`，留空保存后显示空。
- **面板与客户端同步。** `EDITABLE_FIELDS`、字段视图/hint、`sources`、POST 校验、`client/types.ts` 的 `FieldName`/`LaunchView`、`client/config-form.ts` 的 `LABELS` 与数字输入（`type=number`、`min=0`、`step=any`）同批更新；`dist/client.js` 已重建。旧字段与工具入参不变；`deadlineMinutes` 仍是已移除的未知字段，不恢复旧 deadline watch。
- **产品边界同步。** `PRODUCT.md` 第 3、5 条与 `README.md` 的「不做什么」明确：不盯工作会话、不自动升级或催办工作派单；单轮超时提醒是一次性 `unref` 计时器加一句 steer 提醒的有限后台动作，不是常驻轮询。`package.json` 的 `description`、`ABOUT.txt` 同步补充。

## 文档与发布

- `README.md`：开篇与最小种子补单轮超时提醒；启动配置的模板默认、字段表、设置页（数字框、0/留空关闭、旧配置缺字段、首次保存重排边界）同步；新增「派单对话单轮运行超时提醒」一节，写清对象、计时、到点复核、steer 动作、动态阈值文案、清理、重启丢计时与竞态边界；DSBot 身份解析补 `isCurrentBotSession` 与方法缺失时静默；数据落点表未增环境变量（沿用 `DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS`、`DSH_WORKSESSION_CREATE_LEDGER`、`DSH_BOT_STATE_PATH` 等既有路径）。
- 安装与升级仍由用户重载插件/重启宿主加载新代码；本包未自行重启宿主。`package.json` 版本升到 `0.19.0`；`index.js`、`dist/dsbot.js`、`dist/client.js` 三份 tracked 构建产物全部由本轮命令重建（本包主入口是仓根 `index.js`，没有 `dist/index.js`）。

## 测试与实测读数

- `bun test`：**502 pass / 0 fail / 2306 expect() calls / 21 files**（bun 1.3.13）。新增 `test/turn-reminder.test.ts` 23 例（假时钟/假计时器/假宿主 + 真配置读取 + 真身份解析；含构建产物 `index.js` 用真实 60ms 短阈值做的接线冒烟）；同步更新 `test/config.test.ts`、`test/panel.test.ts`、`test/client-bundle.test.ts`、`test/dsbot-identity.test.ts`、`test/dsbot-plugin.test.ts`。覆盖：默认 5 分钟/旧配置缺字段、自定义 10 与 2.5 分钟、0/空/纯空白关闭、下一轮现读新阈值；同一轮只提醒一次、重复 turn/start 不重置、下一轮重置、turn/end 清计时器与下一轮重新计满；仅 Bot 当前会话触发、任意数量 Bot、旧 segments/工作会话/子代理/普通用户/台账目标不触发、身份缺失/旧适配器/抛错不触发、到点前切走或入账工作会话复核；到点只读 `resolveAgent` 确认 `running`（`idle`/状态缺失/查询抛错不投）、只访问 `resolveAgent` 与 `prompt` 且 prompt 一次 `mode=steer`、不调用 LLM/不改权限/不取消、宿主抛错同轮不重试下一轮正常、坏配置 fail-open；注入句柄与真实 `setTimeout` 句柄的 `unref`（`hasRef()===false`）、`dispose` 清理与中止在途、`ctx.effect` fiber 清理、无 effect 回退及无 on 安全返回。
- `bun run build`（bun 1.3.13）：成功重建 `index.js` **206,455 字节**（sha256 `cbdafcff50df919609c601b496e7d22f94199141f2630a68d4aa63f3f08a7da1`）、`dist/dsbot.js` **7,196 字节**（sha256 `4303618a5ab933093d1f948a062f881135b7ddbe511b878aebf3302e6fa3bd94`）。
- `bun run build:client`：成功重建 `dist/client.js` **14,681 字节**（sha256 `31e706d19b4a3e97d1e9434d08b7018bf1f946df58ab97f529d9617629ac65e8`）。
- `npm pack --dry-run`：通过。打包大小 101,316 字节，解包后 342,079 字节，随包 11 个文件：`package.json`、`README.md`、`CHANGELOG.md`、`index.js`、`dist/dsbot.js`、`dist/client.js`、`cordis.patch.yml`、`locale/{zh,en}.json`、`locale/dsbot/{zh,en}.json`；无本机绝对路径、无 `.tmp`、测试或多余文件。
- 未在真实宿主里重启或热重载验证端到端触发（全局规则禁止本执行体自行重启宿主）；本轮证据为宿主安装版源码核查 + 假宿主/构建产物自动化测试；是否生效需用户在合适时机重载插件或重启宿主后观察。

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
