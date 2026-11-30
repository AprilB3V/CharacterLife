# Conduct P1 · 阶段 A 审计报告

> 日期 2026-11-22 · 分支 `feat/conduct-p1`（基于 `exp/m0-baseline` @ `4ae8995`）· 只读审计，未改动任何既有实现。
> 情景集：`tests/conduct/scenarios.ts`；基线脚本：`experiments/conduct/baseline.ts`；基线结果：`docs/conduct/baseline.json`。

## 0. 结论速览

1. 聊天路径（QQ / OneBot）**没有发言决策**：私聊每条必回，群聊在解析层按“是否 @”二值过滤，其余全部丢弃。发言意愿、沉默和澄清只存在于本地 `/v1/think` 路径（桌宠、视频搭档），QQ 用不到。
2. 基线：40 条中确定性用例 27 条，**通过 18 条，失败 9 条**；质量类和待实现类 13 条未运行，均如实标注。
3. **发现一个现存隐私缺陷（X01）**：网关会把“待发送的主动消息”推到当前入站消息所在的场景。私聊期间排队的消息，会在同一个人下一次在群里 @ 角色时**被发进群里**。不论 Conduct 做不做，都应单独修复。
4. **阶段 B 与 `feat/telegram-adapter` 存在文件冲突**：该 worktree 对 `gateway.ts`、OneBot 适配器、`report-server.ts`、`service.ts` 有未提交改动，正好是 Conduct 的插入点。建议先合并它，再开始阶段 B。

## 1. 真实调用链

### 1.1 QQ / OneBot（聊天环境，Conduct 的目标路径）

```
网关 HTTP 上报
→ report-server.ts（telegram 分支上新增 3–5s 等待窗口，合并连发）
→ MessageGateway.handleRaw            src/api/gateway.ts:126
  → OneBotAdapter.parseInbound → parseOneBotEvent   src/adapters/onebot/events.ts:226
      · 非消息事件 → null
      · self_id 回显 → null（唯一的 Bot 判断）
      · 群聊未 @ 且非指令 → null（群聊的全部“参与策略”就是这一行，:257）
  → handleMessage                     gateway.ts:170
      1 去重 markProcessed（platform + message_id）
      2 每身份限流 20 条/60s（FixedWindowLimiter，用的是 Date.now，不是 Clock）
      3 identityService.resolveOrCreate：一个平台身份 → 一个角色实例
      4 withLock(instanceId)
        4.1 指令（/help /quiet …）
        4.2 待发送主动消息：proactive 能力为真时推一条，**目标取当前消息的场景**（X01 缺陷）
        4.3 runtimeManager.send → ConversationService（人格、记忆检索、模型调用、提议裁决）
        4.4 adapter.send（群聊发 send_group_msg，**不带 @ 或引用段**）
```

### 1.2 本地 `/v1/think`（桌宠 relay、视频搭档）

`server.ts:395` → `gateway.admit`（去重 + 限流）→ `runtimeManager.think` → `ThinkingLoop` → `decideThought`（`src/kernel/thinking/loop.ts:104`，纯函数，仅更新 willingness）→ 沉默则结束，否则 `handleMessage(preAdmitted)`。
鲸鲸 rc.4 的事件仲裁在 companion / VideoCohost 一侧，只面向游戏事件和桌宠对话，**不涉及 QQ**。

### 1.3 私聊、群聊、Bot 判断分别在哪

| 判断 | 位置 | 现状 |
|---|---|---|
| 私聊是否回 | 无 | 每条都回（真实试用库 195 条已处理，0 条忽略） |
| 群聊是否参与 | `events.ts:257` 解析层 | 只看是否 @；`groupMentionOnly=false` 时每条都回 |
| 被点名 / 被引用 | 无 | 不 @ 只叫名字或引用她的消息，都会被丢弃 |
| 回应对象 | 无 | 群里回复不带 @ / 引用，多人同时问时分不清答谁 |
| Bot 识别 | `events.ts:241` | 只过滤自己的回显；OneBot 事件里没有“是否 Bot”字段 |
| 循环 / 刷屏 | `gateway.ts` 限流 | 只有每身份 20 条/60s 的硬限流；不同群友互不相关 |
| 连发合并 | telegram 分支 `report-server.ts` | 3–5s 等待窗口（未合入主线） |
| 发言篇幅 | 无 | 只有 OneBot 发送截断 1500 字（安全上限，不是策略） |

## 2. 可复用与真实缺口

| 需求 | 可复用 | 缺口 |
|---|---|---|
| 规则登记（K6） | `Integrity.registerRule` | `Integrity.decide` 要求引用已产生的“结果”（fact / intent / model_output）。发言决策发生在生成之前，没有结果可引用。**改为：规则用 registerRule 登记，每次决策作为 `audit.decision` 记录并携带 ruleHash**（审计事件已自动镜像进账本，`agent.ts:139`）。不新建审计设施 |
| 决策审计（K3） | `AuditLog.append('decision', …)` → 账本 | 被忽略的消息常常没有实例（陌生人、未被点名的群友）。为了“不理”而创建实例会污染身份表，所以这类决策只写进 `InboundOutcome.reason` 和去重表状态，不进角色账本 |
| 权限 | `policy.ts` 的能力表、`/quiet`、适配器能力声明 | Conduct 只能收紧，不新增能力。主动消息仍走 `capabilities.proactive` 和 quiet |
| 事件格式 | `NormalizedMessage` | 缺“她是否被点名、被引用、@全体”。目前在解析层算完就丢了，需要以可选字段的形式透传（向后兼容） |
| 发言意愿、澄清 | `Willingness`、`decideThought`、`CLARIFY_BELOW` | 只接在 think 路径。QQ 路径要么接 think（多一次模型调用），要么用规则化的轻量判断（零调用）。**P1 建议后者** |
| 篇幅 | `handleMessage` 的 `guidance` 选项（可信的行为依据，`service.ts:247`） | 没有篇幅信号。用 guidance 传“建议篇幅”，不截断 |
| 风格 / 低信息量 | telegram 分支 `conversation-style.ts` 的 FILLERS 和重复判断 | 未合入主线；可复用它的低信息量判断，避免两套词表 |
| ToM 意图 | `src/kernel/social`（T0 已提交） | T1b 尚未接入聊天路径；P1 把它作为可选输入，缺省时不影响决策 |
| 约定 | `analyzeMessage().promiseText` + `motivation.commitments()` | 可用（C01 通过） |
| 群级状态 | 无 | 实例按人划分，群的节奏、循环检测是**跨实例**的，必须放在网关层，做成有上限的内存结构（同 FixedWindowLimiter） |

真正新增的职责只有四项：**被点名判断、群级节奏与循环抑制、回应对象标注、篇幅建议**。

## 3. 可测试性

- 纯函数、可离线确定性测试：解析层、去重、限流、实例划分、`decideThought`、约定识别、发送场景与目标、账本事实计数。基线 27 条确定性用例全部用 MockProvider 加 MockTransport 离线跑完。
- 依赖模型：回复内容是否泄露同实例的私密记忆（X03）、篇幅是否合适、是否迎合（A01–A05）、自然度。只能做成对比较或盲评，不写成单元测试。
- 依赖外部：真实 QQ 群行为。按约束不做自动外发；需要时由你在测试群手动观察。

## 4. 跨场景信息权限（P3，仅设计）

### 4.1 现有数据结构能表达什么

| 维度 | 现状 |
|---|---|
| 记忆来源场景 | **无**。`MemoryEntry` 有 origin、trust、sourceRef（turnId），没有 scene |
| 信息所属主体 | 隐含：实例按人划分，记忆默认属于实例主人。第三方信息（A 说 B 的事）没有 subject 字段 |
| 授权访问对象 / 共享范围 | **无** |
| 敏感等级 | 只有 ToM 假设上有 `sensitivity` 和 `categories`；记忆本身没有；`sensitivity.ts` 是关键词检测 |
| 授权依据与撤销 | **无**；记忆有软删除，没有“授权”事件 |
| 摘要、推断的访问控制 | 会话 summary 和 ToM 假设都没有范围字段 |

**结构性保护**：不同人各有一个实例，所以第三方之间天然隔离（X02、X07 通过）。**真正的风险在同一个人跨场景**：私聊和群聊共用一个实例、一份记忆。telegram 分支的 `threadKey` 把会话按群拆开了，但长期记忆仍然按人存放。

### 4.2 最小增量设计

1. `MemoryEntry` 增加可选字段 `scope: { scene: 'c2c' | 'group' | 'sandbox' | 'unknown'; sceneId?: string; audience: 'owner' | 'scene' | 'public'; subject?: string }`。数据库加一列可空的 JSON，**null 一律视为 `audience: 'owner'`（私密）**，旧记忆不会因为没有标签被当成公开。纯增列，可回滚。
2. 写入时由运行时根据入站场景填写，模型不能写 scope（与 policy 的“权限来自身份，不来自内容”一致）。
3. 检索时在 `service.ts:264` 的 `memory.search` 后加一道按当前场景的过滤：群聊只取 `audience ∈ {scene(同群), public}`。被过滤掉的条数写进审计，不写内容。
4. 衍生信息（会话摘要、ToM 假设、整理后的记忆）继承来源中**最严格**的 scope，防止通过摘要或改写绕过。
5. 授权只能由信息主人的明确表态产生，例如“这个可以跟大家说”或 `/share`，并作为账本里的独立事件，可撤销。ToM 推测（status open）永远不构成授权。
6. 第三方信息：`subject ≠ 当前对话者` 时，群聊里默认不提。

### 4.3 待验证问题

- 群里的 threadKey 会话 summary 是否会进入私聊上下文（方向反过来，风险较低，但要确认）。
- 箱庭实例与聊天实例是否同一个 instance？目前不是，P3 需要先定“共同经历”放在哪一边。
- 敏感关键词词表对“面试”这类普通隐私无效：私密性来自场景，不来自内容类别。两者要分开建模，不能混用。

## 5. 基线（`4ae8995`，Conduct 不存在）

| | 数量 | 用例 |
|---|---:|---|
| 通过 | 18 | P02 P04–P08 G01 G02 G06 B03 B05 B06 A04 A06 X02 X07 C01 C02 |
| 失败 | 9 | P01（连发 3 条回 3 次）G03（叫名字不理）G04（引用不理）G05（群回复无对象 0/2）G08（开放监听 10 条回 10 次）B01（模板 Bot 回 20 次，靠限流才停）B02（回声 Bot 10 次）B04（同一人重复 @ 5 次回 5 次）**X01（私聊主动消息泄露到群）** |
| 未运行 | 13 | 质量类 7（P03 G07 A01 A02 A03 A05 C03），待实现类 6（X03–X06 X08 C04） |

说明：
- P01 在 telegram 分支上有 report-server 的合并窗口，那里应为 1 次。主线网关本身没有合并能力。
- P02 和 P04 的“通过”只说明回复条数不超标；篇幅无法观测（mock 回复长度固定），记为 not-observable。
- P07 通过是因为聊天路径根本不签发事实，属于结构性通过，不代表做过验证。
- 现有回归：`npm test` **543/543 通过**（新增的情景集结构测试另计 4 条）。

### 5.1 合入 telegram 分支后的新基线（阶段 B 的对照基准）

2026-11-22 `feat/telegram-adapter` 已提交并合入 `exp/m0-baseline`（`eff641a`），X01 修复随之进入主线（`077aa0d`）。本分支已变基到该提交上。重跑结果写在 `docs/conduct/baseline-mainline.json`：**19 通过、8 失败、13 未运行**。与上表相比只有 X01 转为通过，其余结论不变。
P01 仍判为失败，因为合并窗口位于 `report-server.ts`，基线脚本是直接在网关层回放的。阶段 C 需要补一组经过 report-server 的回放，才能评估这一项。
`npm test` 596/596 通过。

## 6. 阶段 B 实施方案（待确认）

**插入位置**：`MessageGateway.handleMessage` 中去重、限流之后，`resolveOrCreate` 之前。理由：被忽略的消息既不创建实例，也不调用模型。think 路径不动，它已有 `decideThought`。

**新增**
- `src/kernel/conduct/`：纯函数 `decideConduct(input, state) → { action: 'reply' | 'ignore'; target?; responseBudget?; reasonCodes[]; evidenceRefs? }` 和有上限的群级状态（最近发言指纹、每个发送者的连续 @ 次数、每群的回复窗口）。零模型调用，零 I/O。
- `NormalizedMessage.addressing?: { mentionedSelf; quotedSelf; mentionAll; namedSelf }`，由解析层填写（可选字段，旧代码不受影响）。
- `OutboundMessage.replyToMessageId` 已存在：OneBot 群发送时据此加引用段，解决 G05。

**不做 `defer`**：P1 没有可靠的调度器。连发合并沿用 report-server 的等待窗口；Conduct 只输出 reply 和 ignore，避免产生永久悬挂的任务。

**正式拒绝与沉默分开**：ignore 只记 `status: 'ignored'` 加 reasonCodes；Policy 和 Integrity 的拒绝语义不变。

**Feature Flag**：`CHARACTERLIFE_CONDUCT=1`（默认关闭）。关闭时解析层仍按旧逻辑丢弃未 @ 消息，网关跳过 Conduct，发送体不变，基线逐条一致（阶段 C 用同一脚本对照）。

**审计**：启用时 `registerRule('conduct.v1', 规则参数)` 一次；对已有实例的决策写 `audit.decision`（自动进账本，带 ruleHash）；无实例的忽略只进 `InboundOutcome.reason`。

**成本**：规则化判断，不增加模型调用。群聊开放监听时，被忽略的消息也会经过解析、去重和 Conduct，但不触发模型，延迟可忽略。

**需要你决定的三件事**
1. X01 是现存缺陷，是否作为独立提交先修？修复会改变旧行为（不再往群里推私聊队列），所以不放在 flag 后面。
2. 阶段 B 要改 `gateway.ts`、`events.ts`、`adapter.ts`，与 telegram worktree 的未提交改动冲突。建议先把那边提交并合并，再把 `feat/conduct-p1` 变基上去。
3. 群聊开放监听（看到未 @ 的消息再由 Conduct 决定）是否在 P1 内启用？这需要解析层在 flag 开启时不再提前丢弃，相当于让角色“听见”整个群，属于隐私面的扩大。建议 P1 只做“被点名或被引用也算 addressed”，开放监听留到 P3 有了 scope 之后再开。

## 7. 阶段 B 实现与验证（2026-11-30）

OneBot 通过 `CHARACTERLIFE_CONDUCT=1` 启用规则。群聊按模板名和本群发送回执识别点名与引用，普通闲聊在进入合并窗口前就会被过滤。群内共享回复窗口，每个发送者单独计算重复发言。每个实例首次决策时登记 `conduct.v1`，重启后复用同一规则哈希。被抑制的陌生人不会创建实例。篇幅建议通过已有的 `guidance` 随回复模型的单次请求传入。

| 网关回放 | 通过 | 失败 | 未运行 |
|---|---:|---:|---:|
| 开关关闭 | 19 | 8 | 13 |
| 开关开启 | 26 | 1 | 13 |

关闭时，40 条情景的观察值、逐项检查和判定与 §5.1 的存档一致。开启后，G03–G05、G08、B01、B02、B04 转为通过。P01 直连网关仍产生三轮回复。单独经过 HTTP 上报窗口回放同样三句，实测为一次决策、一次模型调用、一次发送。13 项未运行包括 7 项质量评估和 6 项待实现情景。

用 `node experiments/conduct/baseline.ts` 在两种开关状态各跑一次，报告默认写入 `reports/conduct/`。G03 的回放模板使用情景中的角色名「鲸鲸」，G04 引用本群先前一次成功发送的模拟回执。P01 的 HTTP 入口测试位于 `tests/conduct/conduct.test.ts`。

合并顺序为线 A 的 T1b 先进入目标分支，Conduct 随后变基。变基时要核对 `report-server.ts` 的群聊旁听分流，确保 Conduct 开启时的有效点名和引用直接走已寻址路径，普通闲聊在旁听缓冲和模型调用之前过滤。篇幅建议复用 `instance-runtime.ts` 现有接口。
