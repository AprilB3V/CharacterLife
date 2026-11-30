# CharacterLife · TodoList（共享任务与交接）

> 最后整理：2026-11-02 · 仓库：`AprilB3V/CharacterLife` · 当前焦点：**CL-001 记忆与角色归属评测集**
>
> 这里是 **任务状态与下一步的单一入口**，不是取代架构文档、实验报告或 GitHub Issues。讨论中的设想不自动成为实施承诺。
> 主导者决定优先级、设计方向和最终验收；GPT / Claude / Codex 可提议或执行任务，但以仓库代码、测试和可复现实验为准。

## 0. 开工前先读（事实基线）

- [README.md](README.md)：项目定位、已实现范围、验证边界。**以 V0.6 为基线**：六语义微内核、宪法 K1–K6、陪伴扩展、文字箱庭和 Free Roam 内核接入均已有实现；README 记录 **378 项离线/Mock 测试**，不等于这次重新运行过测试。
- [docs/KERNEL.md](docs/KERNEL.md)：Self / Situation / Observation / Memory / Motivation / Affordance 六类语义及扩展边界。
- [docs/AUTONOMY.md](docs/AUTONOMY.md)：驱力、Waker、Mind、自主循环；E0 为规则 Mind 管道验证，**H5 的 E1 真实模型对照尚待执行**。
- [docs/MEMORY_ARCHITECTURE.md](docs/MEMORY_ARCHITECTURE.md)：Template / Instance / Session、记忆来源与状态、上下文预算和恢复。
- [docs/CONSTITUTION.md](docs/CONSTITUTION.md)：身份指纹、意图与世界事实的分离、可核对账本。
- [docs/WORLD_PROTOCOL.md](docs/WORLD_PROTOCOL.md)：动作、回执和幂等协议。
- 外部演示/世界：CharacterLife-World；游戏/实验：Free-Roam（两者暂未公开）。这两个仓库的具体进度**不能**仅据 CL 文档推断。

**当前定位**：CL 是可在持续世界中运行、可检验行为因果与记录可信性的 AI 角色心智内核；不是以全面替代 MaiBot、DSH 或聊天桥接生态为目标。优先复用已有工具，不为“看起来完整”而扩张功能。

## 1. 当前任务（按优先级）

状态：`待办` → `进行中` → `待验收` → `完成`；`待决策` / `暂停` 单独标记。**只有附上可复核证据才可标记完成**。

| ID | 优先级 | 状态 | 工作项 | 最小验收 / 交付 |
|---|---|---|---|---|
| CL-017 | P1 | 待验收 | Self 演化检定 V0.1（Codex，`feat/self-evolution-v01`，2026-11-29）；鲸鲸 QQ 群按兴趣加权自主接话。 | 已验证自主写入、下一次行为选择、SQLite 恢复与 Ledger 重放，运行方式见 [KERNEL §2.1](docs/KERNEL.md#21-self-演化检定-v01)。OneBot 从自主发言的网关回执积累兴趣证据，配置与核验见 [OneBot §9](docs/ONEBOT_SETUP.md#9-按兴趣参与群聊)。 |
| **CL-001** | **P0** | **待办** | **建立记忆过度生成 / 主客体与角色归属错位测试集**。动机来自 MaiBot 使用中的真实观察，不能据此推断已查明其根因。 | 20–30 个脱敏场景；每例记录说话者、被提及对象、引用来源、真实/推测/虚构标签、是否值得长期保留和预期结果；提供一键回归入口及指标定义。**先评测，后改架构。** |
| **CL-002** | **P0** | **待办** | 对照 CL 现有记忆写入/检索与角色身份隔离；分析误写、重复、主体反转及跨会话污染。 | 使用 CL-001 的相同数据和固定评测协议，报告记忆写入精确率、人物归属正确率、跨会话一致性及典型失败记录；明确模型、上下文预算与调用成本。 |
| CL-003 | P1 | 待决策 | 基于 CL-001/002 的失败证据试做 **Observation → 候选记忆 → 受控持久化**，必要时增加实体归属/来源字段。 | 仅处理已复现的错误；不得让对话或插件绕过 Policy 改写 Self/Relationship；现有快照、重放和旧数据兼容测试通过。未证明收益前不重构六语义内核。 |
| CL-004 | P1 | 待办 | **H5 E1**：用真实 LLM Mind 运行驱力干预 A/B；核实管道之外的行为差异。 | 预注册假设、种子、预算、指标；限定 API 调用上限；保存可重放输入输出与结果报告。不得把 E0 的规则 Mind 结果当作 H5 证明。 |
| CL-005 | P1 | 待核验 | 多角色关系认识与角色间观察/对话投递：从单一主要对象关系走向按 agentId 区分，供 CL 箱庭和 Free Roam 使用。 | 先查现有代码及 FR 实现是否已覆盖；如确有缺口，先完成两角色互相辨认、传递可见消息、关系隔离的最小例子；禁止无证据地标记为未实现。 |
| CL-006 | P1 | 待核验 | 世界动作、回执、桥接游标在**进程重启后**的幂等与持久一致性。 | 先核查 V0.6 现状；如仍有内存队列/游标，做中断–恢复测试，确保动作不双重结算，记忆与驱力不重复写入，意图不冒充事实。 |
| CL-007 | P2 | 待决策 | CL 经受控接口接入 DSH/游戏工具，作为可行动作的外部执行器；先做单一游戏动作 PoC。 | 一次“角色决定 → 工具执行 → 权威回执 → 角色下一轮观察”的闭环；失败/超时可观察；外部工具不能直接写人格及世界事实。暂不建设通用插件市场。 |
| CL-008 | P2 | 候选 | 研究 MaiBot、Generative Agents、Concordia 等系统对 CL 的可借鉴机制；按需求选适配而不是整体移植。 | 每个候选写“已有能力 / CL 具体缺口 / 能否复用 / 许可与成本 / 是否值得做”；结论可以是不做。 |
| CL-009 | P2 | 待办 | 校正历史文档中的版本差异与易误解陈述。 | 核对 README 世界交互早期段落与 V0.4 之后受控记忆桥的描述；保留历史版本语境，避免旧文档被误读为当前能力。 |
| CL-010 | P2 | 进行中 | 视频搭档试播接入：独立鲸鲸实例，使用 Open-LLM-VTuber 语音外壳，不改内核、不接入群聊记忆。执行者：Codex；分支：`codex/cl-010-video-cohost`；开始：2026-10-31。 | 模板完整性、现有测试、Mock 和真实模型接口及重启恢复；语音联调与分轨试录由主导者验收。毒舌措辞待确认。 |
| CL-011 | P2 | 待验收 | 《绝命鲸师》第一季剧本接入游戏适配层：事件清单、剧本状态机、flag 候选与收尾审核、每期开场账本、配方栅栏。执行者：Claude；分支：`claude/cl-010-011-video-cohost-season1`（提交 `6e391ef`）；开始：2026-11-01。不改内核，不改游戏读取器。 | 离线 Mock 回放整局 fixture、重启恢复、注入审查测试通过；`npm test` 404/404（2026-11-02 复跑），`npm run typecheck` 通过。缺失事件和已知限制见 `docs/VIDEO_COHOST_SEASON1.md`；实机游戏、真实模型和浮窗联调均未实测。 |
| CL-012 | P2 | 待验收 | CL 后台：六语义可视化、模型提出记忆的待审队列、关键世界事件效果待审、引擎层后台以声明式插件接入（Probably Stolen 插件）。执行者：Claude；分支：`claude/cl-010-011-video-cohost-season1`（提交 `841f918`）；开始：2026-11-01。不改内核。 | 3 项后台 HTTP 测试（鉴权与 Host 校验、记忆审批与重启保留、事件审批与插件操作）；`npm test` 404/404（2026-11-02 复跑），typecheck 通过；离线演示在浏览器中核对过页面。未在实际直播或真实数据库上使用。说明见 `docs/CONSOLE.md`。 |
| CL-013 | P1 | 待验收 | **按《CL 与 VideoCohost 架构评审》整理仓库边界**：删除鲸鲸模板；`criterion` 收窄为 `{ kind, params }`（读取器字段移出内核，旧快照兼容）；`package.json` 加 `exports`（`.`、`/kernel`、`/runtime`、`/api`、`/console`）；VideoCohost 全部改用公开入口。执行者：Claude；分支：`claude/cl-010-011-video-cohost-season1`；开始：2026-11-02。 | CL `npm test` 391/391、typecheck 通过；VideoCohost `npm test` 15/15、typecheck 通过（vendor 工作区同步本次改动后运行）。已合入 main 并打标签 `v0.7.0`（`508b640`，已推送）；VideoCohost 已改钉 `v0.7.0`（扩展提交 `d480492`）。待 Codex 独立审查。 |
| CL-014 | P1 | 待决策 | **双向事件流协议**：`speech.partial / pause / final`、`user.interrupt`、`world.event` 进；`reply.start / delta / yield` 出；事件队列与话轮判断放 CL runtime，ASR/VAD/TTS 是 adapter。 | 草案 `docs/EVENT_STREAM_PROTOCOL.md` 定稿；已核对 Open-LLM-VTuber 不提供中间识别与停顿事件（仅读代码），需写薄语音 adapter，外壳降级为 I/O 或弃用。定稿后再动 runtime。 |
| CL-015 | P2 | 待决策 | **自维护记忆**（提案，未实现）：角色经受控「记忆系统调用」自己写入、改写、归档、存疑、反思；自写记忆必须引用账本记录，上限 `speculation`。见 [`docs/proposals/SELF_MAINTAINED_MEMORY.md`](docs/proposals/SELF_MAINTAINED_MEMORY.md)、DECISIONS §20。 | **依赖 CL-001/002 的失败证据**，与 CL-003 合并评估。先做 `cites` 与引用检查（纯增量），`gate` 模式下行为不变；切 `audit` 前须达到提案 §9 指标。 |
| CL-016 | P2 | 待决策 | **动机模型 v2**（提案，未实现）：饱和驱力、趋近/回避极性、期望（Beta 计数）、价值学习（预测误差）、阈值 + 温度 + 滞后选择。见 [`docs/proposals/MOTIVATION_V2.md`](docs/proposals/MOTIVATION_V2.md)。 | **排在 CL-004（H5 E1）之后**。默认参数下必须退化为 V0.4 行为、现有测试全部不变；学到的参数只由 Runtime 依据世界确认结果写入；H6–H8 先用 RuleMind 验证管道。 |

**建议下一项只执行 CL-001**。其余任务先保留在队列，不构成同时启动的开发计划；若 CL-001 的数据不足以支持实验，先补真实观察再决定是否实施 CL-003。

## 2. 临时研究笔记 / 待证实的问题

- **实际观察（待留证）**：MaiBot 使用中有“记忆生成过多”和“角色归属错位”的体验；请在不泄露群友信息的前提下保存 *原始事件 → 被写入的记忆 → 后续回复*，并区分“主客体记反”“把他人观点当自身人格”“不重要信息被长期保存”等类型。不得直接把这些体验归结为某个项目的确定代码缺陷。
- **记忆研究原则**：来源可追溯 ≠ 语义真实；观察 ≠ 记忆；角色的推测 ≠ 权威世界事实。可允许角色误判，但应可检查、可更正，不能偷偷升级为核心身份。
- **箱庭研究原则**：世界真值、角色观察、角色信念、持久记忆应有不同出处；验证心智机制对行为的因果作用优先于先做华丽 UI。
- **兼容性边界**：Free Roam 的世界规则与胜负、Godot 的表现层不应反向污染 CL 内核。外部项目通过内核公开入口或已定义协议集成。

## 3. 更新与协作约定（供 GPT / Claude / Codex）

1. **接到任务**：先读此文件和相关文档，核对 main 最新代码；认领时写明任务 ID、执行者/分支、开始时间、预计验收证据。不要凭旧会话或旧 README 假定状态。
2. **执行中**：原则上一次只推进一项主任务。发现新想法，优先追加到“候选”或“待决策”，不要自行扩张本轮工程范围。
3. **提交后**：更新状态，并附链接到 commit / PR、测试命令与结果、报告路径、已知失败或阻塞；`完成` 需要实际验收而不是只生成代码。
4. **冲突处理**：提交前重新读取本文件，合并他人改动；不要用旧副本整文件覆盖最新版本。对并发写入优先走独立分支和 PR。
5. **共享与隐私**：本文件可公开查看；不要在仓库放 API Key、真实聊天原文、群友身份、私人关系数据或未经授权的素材。必要时用匿名样例与本地私有数据路径引用。
6. **维护原则**：新任务必须有目标、边界和最小验收；不确定标“待核验”；取消任务注明原因。项目作者拥有最终取舍权。此文件**不会自动同步聊天内容**，工作完成后需要显式提交更新。

## 4. 交接记录

- **2026-10-29**：建立共享 TodoList。基于主分支 README（V0.6）、KERNEL / AUTONOMY / MEMORY_ARCHITECTURE / CONSTITUTION 的现有说明整理；新增记忆过度生成与角色归属错位问题的评测任务。**本次只做文档整理，未运行测试、未修改实现。**

- **2026-10-31 · CL-010 / Codex**：独立视频模板、启动入口和接入说明初稿；`npm test` 378/378，Mock HTTP 和重启后实例及记忆数量恢复通过。毒舌语气、真实模型、语音、录制未验收；现有记忆即时写入，录后审核机制尚缺，不标记完成。详见 `docs/VIDEO_COHOST_SETUP.md`。

- **2026-11-01 · CL-011 / Claude**：第一季剧本接入 `examples/video-cohost/season/`，适配层改为“flag 只提候选、审核后入账、按游戏天数结算”；击杀、剧情、节拍、共犯账记忆均带世界事件出处，剧透栅栏按本局 run 计算。新增 4 项离线测试，改写 2 项旧 flag 测试；`npm test` 397/397，typecheck 通过。缺失事件：sale、rent_due、inspection_*、fine、raid、evidence_removal_used、achievement、store_bought、game_over 等，详见 `docs/VIDEO_COHOST_SEASON1.md`。未实测、未提交、未开 PR。

- **2026-11-01 · CL-012 / Claude**：后台在 CL 进程内运行，只监听 127.0.0.1:8788，使用独立令牌。模型提出的记忆进入待审队列，批准后按原身份写入；关键世界事件实时进入观察，但推进节拍和写剧情记忆要等批准，日常事件直接生效。游戏适配层通过 `consolePlugin()` 提供四个面板。`npm test` 400/400。已知限制：约定识别不经审批，审计页只显示本进程内的事件。

- **2026-11-02 · 进度整理 / Claude**：CL-011、CL-012 此前记为“未提交”，实际已分别提交于 `claude/cl-010-011-video-cohost-season1`（`6e391ef`、`841f918`），并追加修复 `f4a39a8`（对话：结构化输出缺失时重试；放开 token 上限）。本地复跑 `npm test` 404/404、`npm run typecheck` 通过。该分支尚未合并入 `main`；CL-001 仍为下一项优先任务。

- **2026-11-02 · 扩展拆分 / Claude**：鲸鲸视频搭档与第一季剧本（`examples/video-cohost/`、`season/`、相关测试与文档）已移至独立仓库 `AprilB3V/CharacterLife-VideoCohost`，以 submodule 固定本分支 `f4a39a8`。本分支移除这些副本，仅保留核心改动与 `examples/characters/jingjing.ts` 角色模板。`npm test` 389/389，typecheck 通过。核心控制台（`src/console/`）的测试原位于扩展仓库中，本仓库暂无该测试，需补充。

- **2026-11-02 · CL-013 架构整理 / Claude**：依据《CL 与 VideoCohost 架构评审》完成前三步的代码部分。CL：删除 `examples/characters/jingjing.ts`（`relaxed-memory` 测试改用默认模板）；`Commitment.criterion` 改为 `{ kind, params }`，`MotivationSlot` 载入/写入时把旧扁平字段折叠进 `params`；新增 `src/runtime/index.ts`、`src/api/index.ts`、`src/console/index.ts` 与 `exports`；新增 `tests/public-api.test.ts`。`npm test` 391/391，typecheck 通过。VideoCohost：所有 import 改为公开入口，鲸鲸模板以扩展内副本为准，新增 `criterion.ts` 声明当铺判定参数，加 `file:vendor/characterlife` 依赖、tsconfig 与 typecheck；`npm test` 15/15，typecheck 通过。文档：KERNEL §5、ARCHITECTURE §11、DECISIONS §19、新增 `docs/EVENT_STREAM_PROTOCOL.md` 草案。随后提交 `508b640`，快进合入 main，打标签 `v0.7.0` 并推送；VideoCohost 改钉 `v0.7.0` 后复跑 `npm test` 15/15、typecheck 通过（扩展提交 `d480492`）。

- **2026-11-04 · 协作入口 / Claude**：新增 `AGENTS.md`（开工顺序、三类文件分工、硬约束、仓库边界、收尾规则）和 `CLAUDE.md`（引用 AGENTS.md，供 Claude Code 自动加载）；`docs/DECISIONS.md` 开头补追加规则；README 文档索引加协作入口。只改文档，未运行测试、未改实现。分支：`claude/agent-entry`。

- **2026-11-04 · CL-015 / CL-016 提案 / Claude（网页对话）**：把与主导者在网页对话中讨论的两份设计写回仓库：`docs/proposals/SELF_MAINTAINED_MEMORY.md`（自维护记忆：两层真值、记忆系统调用与内核检查、三种节律、`gate`→`audit`、评测指标）与 `docs/proposals/MOTIVATION_V2.md`（动机模型 v2：饱和驱力、趋近/回避、期望与价值学习、约束与塑形分离、气质参数默认退化为 V0.4）；DECISIONS 追加 §20；TodoList 新增 CL-015、CL-016（均为待决策，分别依赖 CL-001/002 与 CL-004）；README 文档索引加提案入口。**只改文档，未改实现。** 本地 Node 22.23.4 不识别 `--test-isolation=none`（DECISIONS §16.1 第 5 条），改用 `node --test --experimental-strip-types "tests/**/*.test.ts"`：391/391 通过；`npm run typecheck` 通过。分支：`claude/memory-motivation-proposals`。

- **2026-11-23 · 角色包 v1 / Claude**：新增纯数据角色包格式：`src/character/pack.ts`（校验、加载、生成模板，一次列出全部问题；路径不得越出包目录）、`docs/CHARACTER_PACK.md` 与中文版、`docs/schemas/character-pack.v1.schema.json`（编辑器提示）、`npm run pack:check`、参考包 `characters/shen-zhiwei`（哈希与内置默认模板一致）。`CHARACTERLIFE_CHARACTER_PACK` 接入 st / telegram / onebot 入口，模型名随包变为 `characterlife/<id>`；三个入口启动时检查数据库是否属于该角色，不匹配就退出并说明原因（此前只表现为每条回复 502 NO_REPLY）。DECISIONS 追加 §21。新增 `tests/character-pack.test.ts` 6 项，`npm test` 607/607；typecheck 通过（借用主检出的 tsc 与 @types）。实测：沈知微包接已有数据库继续对话；改内容不升版本、换别的角色时服务拒绝启动并给出提示。未做：模板迁移命令、SillyTavern 角色卡导入、QQ 官方入口未接角色包。

- **2026-11-23 · 酒馆英文文档与 UI 实测 / Claude**：新增英文 `docs/SILLYTAVERN_SETUP.md`（原中文版改名为 `SILLYTAVERN_SETUP.zh-CN.md`），配三张截图（`docs/images/sillytavern/`）。首次在浏览器里做了酒馆 UI 全链路：SillyTavern 1.19.0（临时数据目录与配置，未动本机酒馆数据）+ `st:server` + 本机 Ollama qwen3:8b；API 面板连接显示 Valid，流式聊天正常，新开聊天并删除旧聊天文件后仍准确复述约定。只改文档，未改代码，未跑 `npm test`。未测：酒馆群聊、多用户共用一个 API。


- **2026-11-24 · dsh 入口与测试者指南 / Claude**：新增 dsh 聊天入口：`integrations/dsh/`（dsh 插件包，把本机 CL 服务端注册成模型，关掉会把框架文本当 user 消息发给角色的预设、运行环境快照和模型起标题）、`npm run dsh:install` / `npm run dsh:chat`（`examples/dsh/`）。新增 `docs/AGENT_INSTALL.md`（给 AI agent 的分步安装脚本，Key 只由用户写进 `.env`）、`docs/DSH.md` 与中文版、`docs/TESTER_GUIDE.zh-CN.md`（试用清单 + 反馈问卷，问卷前半兼作目标用户筛选）；README、README.zh-CN、AGENTS.md 加入口。DECISIONS 追加 §22。`npm test` 607/607，typecheck 通过。实测（Windows、dsh 0.2.0-rc.2、Ollama qwen3:8b，临时 DSH_HOME）：从干净克隆按 AGENT_INSTALL 走完 demo、smoke、dsh:install（重复运行无副作用）、dsh:chat；每轮只发一次请求、无标题请求；重启后在 dsh 新会话里角色记得之前的事。未测：真正由 dsh agent 读文档自装、macOS/Linux、DeepSeek 等托管模型经 dsh。

- **2026-11-24 · 用户自建角色 / Claude**：`npm run studio` 角色工作室（`src/studio/`，本机网页，一次性链接 + cookie，校验 Host/Origin）：导入酒馆角色卡（`src/character/st-card.ts`，PNG/JSON，V1–V3）、一句话让模型起草（`src/character/pack-draft.ts`）、表单编辑并实时校验，保存到 `characters/<id>/`（`src/character/pack-library.ts`，人设变了才升版本）。`st:server` 改为运行 `characters/` 里的所有角色，每个角色一个数据库，`src/api/character-router.ts` 按 `model` 分发；三个入口启动时自动把旧版本对话迁移到新版本（`CHARACTERLIFE_AUTO_MIGRATE=false` 可关）。`.gitignore` 忽略用户角色。DECISIONS 追加 §22。新增 `tests/character-library.test.ts`、`character-card.test.ts`、`character-studio.test.ts` 共 10 项，`npm test` 617/617，typecheck 通过。实测：浏览器里用本地 qwen3:8b 一句话起草「林雾」并保存、改人设升到 v3；导入 PNG 卡保存后立绘与 `knowledge/card.md` 落盘；`st:server` 下拉列出 3 个角色，和新角色聊天后改人设重启，日志显示 `inst_001 v2 → v3，记忆保留` 且继续可聊（Mock 模型）。未做：热加载、世界书注入、时间线编辑、Telegram/OneBot 多角色、桌宠换角色；合并 main 后已补酒馆中英文文档的多角色说明；Docker 镜像内置 `characters/`（实测列出 3 个角色），自建角色挂载到 `/app/characters`。

- **2026-11-24 · 示例角色鲸鲸 / Claude**：新增 `characters/jingjing`（以视频搭档仓库 QQ 闲聊版 v3 为底稿，去掉当铺、店主和游戏边界，主导者已审阅修订）和英文版 `characters/jingjing-en`；未指定角色时默认鲸鲸。发现英文角色会用中文回复（内核输出协议写死「中文回复」），新增 `CharacterProfile.replyLanguage`：非中文角色包自动填入，系统提示词按它要求回复语言；中文包哈希不变。DECISIONS §22 加两行。新增 1 项测试，`npm test` 618/618，typecheck 通过。实测（本地 qwen3:8b）：中英文鲸鲸各 5 轮，语言、边界、口吻符合人设。

- **2026-11-29 · CL-017 / Codex** 在自主循环接入 Self 反思、掷骰与 Ledger 投影。48 模拟小时内沈知微形成修旧书兴趣和修书能力认知，10 次检定重算一致，完整链核对通过。同处境对照中，读取已学兴趣后从休息改选修书。新增 8 项测试覆盖真实世界回执、脚本模型提议、拒绝与失败、掉盘重试、SQLite 重启和下一轮聊天。独立审查发现的 SQLite 键序、断链和擦除权威后的证据失效问题已修正。全量 `npm test` 626/626，`npm run typecheck` 通过。校准与真实模型自然反思频率留待实验。见 DECISIONS §23。

- **2026-11-30 · OneBot 识图 / open_floor / 社交认知收口 / Claude**：把主检出上未提交的改动分两批提交到 `feat/onebot-vision-social`：后台模型 Key 改为 DPAPI 加密存储（`cc6470e`）；群聊识图（`ONEBOT_VISION`）、公开邀聊 `open_floor`、社交认知开关 `CHARACTERLIFE_SOCIAL` 与群场景不写个人记忆（`452ae28`）。随后合入 main（含 #26–#28，`b1ad456`），与 Conduct 的点名/引用判定、兴趣加权、多角色酒馆服务合并；`tests/console-model.test.ts` 改为检查 Key 加密落盘，重启经控制台解密。`npm test` 718/718，`npm run typecheck` 通过。未验证：更新后的真实 QQ 群识图与 open_floor 收发；未推送。
