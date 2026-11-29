# 六语义微内核（V0.5）

> CharacterLife 的底层现在是一个零依赖的微内核：`src/kernel/`。
> 陪伴角色（聊天、关系、QQ/OneBot/酒馆适配）、文字箱庭里的自主角色、
> 以及独立仓库里的 Free Roam 斗场角色，都是建在它上面的扩展。

## 1. 一个角色 = 六个语义槽 + 一条提议—裁决通道

```
                         AgentCore（src/kernel/agent.ts）
 ┌──────────────┬──────────────┬──────────────┬──────────────┬──────────────┬──────────────┐
 │ self         │ situation    │ observation  │ memory       │ motivation   │ affordance   │
 │ SelfSlot     │ SituationStore│ ObservationLog│ MemoryStore │ MotivationSlot│ AffordanceRegistry│
 │ 只读人格     │ 由观察推出的 │ 只追加的感知 │ 带出处的记忆 │ 内驱力 / 目标│ 各扩展登记的 │
 │ + 身心状况   │ 处境信念     │ 流（带可信度）│ + 关系认识   │ / 承诺账本   │ 可行动作     │
 └──────────────┴──────────────┴──────────────┴──────────────┴──────────────┴──────────────┘
                                   │ 所有持久状态的改变
                                   ▼
                    submitProposals → PolicyEngine（能力 × 路径 × 规则）→ 审计（带语义标签）
```

六类是**领域语义**，不是六个服务：它们共用一个状态存储与一个裁决通道。
语义的作用是给每一条可写状态一个明确的归属（`semanticOf`），让权限、审计与 Mind 的输入都能按语义组织。

| 可写路径 | 语义 | 说明 |
|---|---|---|
| `profile.*` | self | 只读人格，需要 `profile:write` |
| `dynamic.mood.* / activity.* / energy` | self | 身心状况 |
| `dynamic.goals / drives.* / doNotDisturbUntilSim / lastDecisionAtSim` | motivation | 目标、内驱力、自己接受的约束 |
| `relationship.*` | memory | 关系是对他人的记忆与认识 |
| `memory.*` | memory | |
| `timeline.*` | situation | 已知的未来事件 |
| `policy.*` | governance | 不属于心智语义 |

有测试逐条核对：白名单里的每一条路径都必须有归属，每条审计记录都带 `semantic`。

## 2. 槽各自的纪律

- **Self** 保留深冻结的角色模板。身心状况经状态提议写入。兴趣与自我认知由带证据的检定形成，读写约定见下节。
- **Situation**：是**信念**，不是世界真值的镜像。只在收到新观察时更新，中间可能过时。
- **Observation**：除 `runtime` 来源外默认不可信，只能进数据区。陪伴角色的用户消息、箱庭的世界观察都进这里。
  观察不是记忆：哪些值得记住由消费方按显著性决定。
- **Memory**：带来源、时间、认识论状态（fact / speculation / fiction）。世界记忆只能来自 `runtime_event`。
- **Motivation**：驱力只有运行时能写、只在世界确认成功时缓解；承诺的**当前状态**在这里，**历史证据**在 Memory。
  承诺只能结算一次。
- **Affordance**：各扩展登记 provider（陪伴：对话五动作；箱庭：世界动作清单 ∩ 处境信念）。
  清单是「可以提议什么」，成败由准入闸门与世界决定。

### 2.1 Self 演化检定 V0.1

在内核仓库运行以下命令，可以观察沈知微在文字箱庭生活两天后的兴趣、自我认知和逐次重放核对结果。

```sh
npm run sandbox -- --self-evolution --seed 1 --hours 48 --quiet
```

箱庭在 `experiments/sandbox/.data/rule-B-s1-self/ledger.jsonl` 保存逐条记录。查找 `self.reflection` 可以看到本次触发原因、Mind 提议、证据编号、裁决码，以及实际掷骰后的骰面、总分、压力和前后差异。记录中的 `level` 和 `delta` 使用百分点。兴趣的数值代表强度，自我认知的数值代表对固定表述的置信度。

宿主在第一条世界事实前登记名为 `world` 的种子流，向 `WorldBridge` 提供可签发 `world.action` 的凭据，向 `AutonomyRunner` 传入 `selfTopics`。每个主题把一个可执行动作关联到兴趣和自我认知的表述。箱庭提供修旧书、逛旧货摊和找周老师闲聊三个示例。系统在既有唤醒轮次附上反思机会。当天重复同项活动可触发检定，跨模拟日的未检定经历也可触发周期整理。模型可提议一个属性、方向和依据，也可以返回 `null`。

读取 `agent.self.evolution?.entries()` 可获得当前有效条目。规则 Mind 在满足紧迫驱力后优先选择此地可做的已学兴趣，LLM Mind 和聊天服务在下一轮的资料区读取这些条目。读写使用同一角色实例的 Ledger。SQLite 会话自动恢复这份账本；使用 JSON 快照的宿主需另存并恢复 Ledger。旧实验沿用原入口，加入 `--self-evolution` 即可开启这一版检定。

`verifyReplay()` 从历史提议和当时可用的事实重算每条裁决。它返回通过的检定数，发生差异时给出首条无法重算的账本序号。重放需要保留相关证据正文。规则初值见 [DECISIONS §23](DECISIONS.md#23-self-演化检定-v01-2026-11-29)。

## 3. 自主循环与多角色宿主

```
AgentHost.tick()
  ├─ WorldDriver.step()          世界推进：结算动作、产生观察（TextWorld / Godot / 斗场）
  ├─ hooks.beforeAgents()        实验干预、导演事件
  ├─ for agent in order:         固定顺序或轮转（避免永远先手）
  │    AutonomyRunner.step()
  │      bridge.sync()           世界 → Memory / Motivation / Observation / Situation
  │      decideWake()            纯函数：不醒就不调用模型
  │      Mind.decide(六语义快照) 规则 / LLM（可录制回放）
  │      admitWorldIntents → WorldService.admit()
  └─ clock.advance(tickMs)
```

胜负、回合、谁能听见谁 —— 都是**世界规则**，由 `WorldDriver` 实现，不进内核。
Free Roam 的斗场「宪法」会作为一个 WorldDriver 接进来。

## 3.5 完整性层（V0.6 · 宪法 K1–K6）

认知层回答"角色怎么想、怎么做"，完整性层回答"它经历过的事，事后能不能被信任"。
两层都在 `src/kernel/`，完整性层在 `src/kernel/integrity/`，条文见 [`CONSTITUTION.md`](CONSTITUTION.md)。

- `AgentCore({ integrity })`：每条审计事件镜像进哈希链账本，带身份指纹；人设替换写身份修订；
- 自主循环：准入的动作登记为**意图**；世界回执与观察由世界**权威**签发为**事实**；LLM 原始输出入账；
- 陪伴角色：恢复流程从 SQLite 的 `ledger` 表恢复账本并核对，断链写进恢复报告；
- 世界层（Free Roam）：用 K4 种子流、K5 封存、K6 预先登记实现心声分级与挑局。

## 4. 边界（有测试断言）

- `src/kernel/**` 只 import 自己和 `node:` 内置模块；
- `src/kernel/world/**` 不 import memory / agent / cycle / semantics（世界协议无法改写角色状态）；
- 外部项目只从包的公开入口 import（见 §5），不引用 `src/**` 下的内部路径；
- 承诺的 `criterion` 只有 `kind` 和不透明的 `params`，判定与结算由扩展完成（例如 VideoCohost 的当铺读取器连续性），
  旧快照里的扁平字段在载入时折叠进 `params`。

陪伴扩展的位置不变（`src/runtime`、`src/conversation`、`src/adapters`、`src/api`、`src/character`、
`src/persistence` …），它们现在 import 内核。`CharacterWorkspace extends AgentCore`，
旧的快照格式、SQLite 事件日志与重放全部兼容（测试覆盖）。

## 5. 外部仓库的接入方式（公开 API）

`package.json` 的 `exports` 定义公开面：**列出来的就是本体，没列出来的就是内部实现**，内部文件可以随时重构。

| 入口 | 文件 | 内容 |
|---|---|---|
| `characterlife` | `src/index.ts` | 类型、时钟/随机/id 工具、策略与审计、工作区、对话服务、模板、持久化、平台适配协议 |
| `characterlife/kernel` | `src/kernel/index.ts` | 六语义微内核、完整性层、世界端口、自主循环 |
| `characterlife/runtime` | `src/runtime/index.ts` | `InstanceRuntimeManager`、`InstanceExtension` 钩子、工作区 |
| `characterlife/api` | `src/api/index.ts` | `assembleRuntime`、`loadEnvConfig`、HTTP 服务 |
| `characterlife/console` | `src/console/index.ts` | 主人后台服务与插件协议 |

接入方式：把 CharacterLife 作为 git submodule 放在 `vendor/characterlife`，钉在 **main 上的版本标签**（不钉功能分支），
再在扩展的 `package.json` 里声明 `"characterlife": "file:vendor/characterlife"` 并 `npm install`。
npm 会在 `node_modules/characterlife` 建一个指向子模块的链接；Node 解析到真实路径（不在 `node_modules` 内），
所以零构建的类型擦除照常工作。需要发 npm 包时，再给公开入口加 `tsc` 构建产物。

## 6. 尚未做的（等宪法）

- 多角色之间的关系：现在的 `relationship` 是「对主要对象（陪伴场景的用户）」的单一关系；
  斗场需要按对象分开的关系认识（`relations[agentId]`），形状等宪法确定后再加。
- 角色之间说话：由世界投递成对方的 `agent` 来源观察（谁能听见是世界规则）。
- 心声可见性（public / private / 稍后揭晓）与罐主的特殊观察权限：由日志与 Policy 能力实现，接口待定。
- 「我知道自己是 agent」的元认知层：Self 槽的第二层，待角色设定确定。
