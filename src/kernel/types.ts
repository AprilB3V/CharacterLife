/**
 * CharacterLife 内核领域类型（V0.5 · 六语义微内核）。
 *
 * 这里只放内核需要的类型：记忆、状态、提议与裁决、世界动作、决策结果、LLM Provider。
 * 陪伴扩展（聊天、时间线、消息信号、对话结果）的类型在 `src/types.ts`，
 * 那个文件同时 re-export 本文件，旧代码的 import 路径不受影响。
 *
 * 原说明：
 *
 * 设计约束：这一层不引用任何 LLM SDK、不引用任何运行时框架，是纯数据契约。
 * Conversation / Runtime / Memory / Policy 四个模块都只通过这里的类型互相通信，
 * 因此任何一个模块都可以被替换（例如换成 SillyTavern 适配层或游戏引擎驱动）。
 */

export type ISOTime = string

/* ==========================================================================
 * Memory · 记忆区
 * ========================================================================== */

/** 可变记忆的两类；角色核心设定由 CharacterProfile 单独持有（不可变）。 */
export type MemoryKind = 'episodic' | 'user'

/**
 * 认识论状态：
 * - fact        已确立的事实（用户明确说过，或事件确实发生）
 * - speculation 角色推断 / 猜测
 * - fiction     虚构剧情内发生、但不对应现实事实的共同经历
 */
export type EpistemicStatus = 'fact' | 'speculation' | 'fiction'

export type MemoryOrigin =
  | 'user_message'
  | 'character_message'
  | 'runtime_event'
  | 'user_confirmed'
  | 'character_inference'
  | 'import'

/**
 * `untrusted` 表示内容整体来自不可信文本（可能携带提示词注入）。
 * 这类记忆只允许出现在「数据区」，绝不允许被拼进系统指令区。
 */
export type TrustLevel = 'trusted' | 'untrusted'

export interface MemoryEntry {
  id: string
  kind: MemoryKind
  title: string
  content: string
  status: EpistemicStatus
  origin: MemoryOrigin
  trust: TrustLevel
  /** 用户记忆：true 表示用户明确确认过，false 表示角色推测 */
  confirmed: boolean
  /** 0..1，影响检索排序与上下文预算 */
  salience: number
  tags: string[]
  createdAtSim: number
  createdAtWall: ISOTime
  sourceRef: string | null
  /** 软删除时间（保留审计，不物理擦除） */
  deletedAtSim: number | null
}

export interface MemoryQuery {
  text?: string
  kinds?: MemoryKind[]
  tags?: string[]
  status?: EpistemicStatus[]
  /** 是否包含已软删除的记忆（导出/审计用） */
  includeDeleted?: boolean
  limit?: number
}

/** 不可变的角色核心设定。任何聊天都无法改写它。 */
export interface CharacterProfile {
  id: string
  name: string
  age: number
  occupation: string
  background: string
  /** 核心性格 —— 权限层把它视为只读 */
  traits: string[]
  values: string[]
  interests: string[]
  dislikes: string[]
  speechStyle: string
  /** 角色的个人目标（不是用户目标） */
  goals: string[]
  /** 角色自己坚持的内容边界 */
  contentBoundaries: string[]
  /** 关系升温的必要条件说明，供策略层与提示词共同使用 */
  relationshipNotes: string
  /**
   * 短人设（可选）：生成回复时代替完整设定注入，让角色说话更像本人而不是在念设定。
   * 说话风格与内容边界始终照常注入；完整设定仍用于状态管理、自主循环与审计。
   */
  shortPersona?: string
  /**
   * Language of the character's replies as a BCP 47 tag (e.g. "en"). Unset means Chinese, the
   * kernel's default; character packs set it for every other language. Part of the content hash.
   */
  replyLanguage?: string
  version: number
  /** 标记字段：运行时用 Object.freeze 深冻结，防止意外改写 */
  immutable: true
}

/* ==========================================================================
 * Runtime · 工作区
 * ========================================================================== */

export interface Mood {
  label: string
  /** -1..1 */
  valence: number
  /** 0..1 */
  arousal: number
}

export interface Activity {
  label: string
  sinceSim: number
  /** 忙碌到何时（此期间主动打扰会降低体验，决策层会考虑） */
  busyUntilSim: number | null
}

export interface CharacterGoal {
  id: string
  title: string
  /** 0..1 */
  progress: number
  kind: 'personal' | 'relational'
}

export interface Boundary {
  id: string
  statement: string
  kind: 'character_preference' | 'user_request' | 'content'
  sinceSim: number
  active: boolean
}

export type MilestoneKind =
  | 'promise_kept'
  | 'promise_broken'
  | 'boundary_respected'
  | 'boundary_violated'
  | 'shared_experience'
  | 'conflict_repaired'

/** 关系变化的唯一依据：可追溯的里程碑，而不是聊天次数。 */
export interface Milestone {
  id: string
  title: string
  kind: MilestoneKind
  atSim: number
  evidence: string
}

export type RelationshipStage = 'stranger' | 'acquaintance' | 'familiar' | 'friend' | 'close'

export interface RelationshipState {
  /** 0..100 熟悉度：来自共同经历的数量与质量 */
  familiarity: number
  /** 0..100 信任度：来自守约/越界的净证据 */
  trust: number
  stage: RelationshipStage
  boundaries: Boundary[]
  milestones: Milestone[]
  lastInteractionSim: number | null
  /** 用户越界次数（含未处理的分歧） */
  boundaryViolations: number
}

/**
 * 一条内驱力的**存储值**（V0.4 自主运行）。
 *
 * 只存「上次被确认的水平 + 时刻」，当前值是时间的确定性函数
 * （见 `src/autonomy/drives.ts`）：衰减不需要每个 tick 写一次状态，
 * 只有真正改变驱力的事件（例如世界确认「吃到了面包」）才产生提议与审计。
 *
 * 语义：`level` 是**压力**，0 = 完全满足，1 = 最迫切。
 */
export interface DriveLevel {
  /** 0..1 */
  level: number
  /** 该水平被确认的模拟时刻 */
  atSim: number
}

/**
 * 一条承诺（Motivation 的承诺账本）。
 *
 * 只记**当前状态**；承诺是怎么来的、后来发生了什么，由带出处的记忆保存。
 * 字段与 V0.1 的 `TrackedPromise` 完全一致（后者现在是它的别名），旧快照可直接读取。
 */
/**
 * 承诺的可验证判定条件。
 *
 * 内核只认 `kind` 与不透明的 `params`：判定什么、何时结算由扩展决定
 * （通过 `InstanceExtension` 钩子读取证据后调用 `motivation.settle`）。
 * 世界、局次、读取器日志等概念都属于具体扩展，不进入内核类型。
 */
export interface CommitmentCriterion {
    kind: string
    params: Record<string, unknown>
}

export interface Commitment {
    owner?: 'user' | 'character'
    sourceRef?: string | null
    evidenceRef?: string | null
    criterion?: CommitmentCriterion
  id: string
  text: string
  madeAtSim: number
  dueAtSim: number
  status: 'open' | 'kept' | 'broken'
  /** 对谁的承诺（用户 / 另一个角色 id）；V0.1 数据没有这个字段 */
  counterpart?: string | null
}

export interface CharacterDynamicState {
  mood: Mood
  activity: Activity
  /** 0..1 */
  energy: number
  goals: CharacterGoal[]
  /** 用户明确要求「暂时不要打扰」时的静默截止时间 */
  doNotDisturbUntilSim: number | null
  lastDecisionAtSim: number | null
  /**
   * 内驱力（V0.4，可选）。不启用自主运行的部署里不存在这个字段，
   * 旧快照与旧事件日志因此无需迁移。
   *
   * 只有 `RUNTIME_ACTOR` / `OWNER_ACTOR`（`state:write:drives`）能写；
   * 聊天模型即使拿到了 `state:write:dynamic` 也改不了自己的驱力。
   */
  drives?: Record<string, DriveLevel>
}

/* ==========================================================================
 * Policy · 规则与权限层
 * ========================================================================== */

export type Capability =
  | 'self:reflect'
  | 'state:read'
  | 'state:write:dynamic'
  | 'state:write:relationship'
  | 'memory:write'
  | 'memory:delete'
  | 'memory:export'
  | 'profile:write'
  | 'policy:write'
  | 'timeline:write'
  | 'external:send'
  /** V0.4：内驱力只能由确定性运行时写入，聊天层没有这个能力 */
  | 'state:write:drives'

export type ProposalTarget = 'dynamic' | 'relationship' | 'memory' | 'profile' | 'policy' | 'timeline'

export type ProposalOp = 'set' | 'increment' | 'append' | 'delete'

/**
 * 一次状态变更提议。模型、事件、用户请求都只能产出提议，
 * 是否生效由 Runtime + Policy 共同裁决。
 */
export interface StateProposal {
  id: string
  target: ProposalTarget
  op: ProposalOp
  /** 例如 'mood.label' / 'trust' / 'goals' / 'traits' */
  path: string
  value: unknown
  /** 人类可读的变更理由，写进审计日志 */
  reason: string
  evidence: string[]
}

export type PolicyCode =
  | 'ALLOWED'
  | 'VALID_VALUE'
  | 'CAPABILITY_MISSING'
  | 'PROTECTED_PROFILE'
  | 'PROTECTED_POLICY'
  | 'PATH_NOT_ALLOWED'
  | 'DELTA_CLAMPED'
  | 'INVALID_VALUE'
  | 'MILESTONE_REQUIRED'
  | 'BOUNDARY_CONFLICT'
  | 'RATE_LIMITED'
  | 'UNTRUSTED_CONTENT_ESCALATION'

export interface PolicyDecision {
  allowed: boolean
  code: PolicyCode
  reasons: string[]
  severity: 'info' | 'warn' | 'deny'
  /** 规则把非法值夹到合法范围后，仍想写入的提案 */
  adjusted?: StateProposal
}

/* ==========================================================================
 * World · 世界动作（模型输出与调用方结果的结构）
 *
 * 只放「模型能产出」与「调用方能读到」的形状；动作记录、回执与队列
 * 由 `src/world/` 持有。这里刻意不引用世界模块，保持类型图是单向的。
 * ========================================================================== */

/**
 * 动作生命周期。
 *
 * pending   已登记，等待世界领取
 * dispatched 世界已领取，结果未知
 * succeeded/failed/rejected  终局（由世界回执决定）
 * expired   窗口/租约耗尽仍无回执
 */
export type WorldActionStatus =
  | 'pending'
  | 'dispatched'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'expired'

/**
 * 叙述许可：该状态下允许回复里出现哪种时态。
 * 派生值，不入库、不可由模型覆盖。
 */
export type WorldActionNarration = 'intent' | 'uncertain' | 'done' | 'failed'

/**
 * 模型给出的动作候选（不可信输入，必须经准入闸门与白名单校验）。
 *
 * 注意：这不是执行指令，也不是 `StateProposal`。它只是一个「请求」。
 */
export interface WorldActionCandidate {
  verb: string
  target?: string | null
  args?: Record<string, unknown>
  reason?: string
  evidence?: string[]
  expectation?: string | null
}

/**
 * 一条世界动作的观察结果。
 *
 * `summary` 是世界回执里的**自由文本**，只给调用方与将来的数据区使用；
 * 进入 system 块的一律是结构性字段（动词/目标/结果码），见 `worldContextLines`。
 */
export interface WorldObservation {
  actionId: string
  verb: string
  target: string | null
  status: WorldActionStatus
  narration: WorldActionNarration
  atWorldTimeMs: number | null
  summary: string | null
  code: string | null
}

/**
 * 本进程内的世界事件上下文。
 *
 * `persistent: false` 是刻意的：长期记忆尚未落实事务级一致性，
 * 所以这里只代表「当前进程已经确认过的事」，不能当作跨会话世界记忆。
 */
export interface WorldEventContext {
  source: 'in-process'
  persistent: false
  /** 已确认的结果（成功 / 失败 / 未发生） */
  confirmed: WorldObservation[]
  /** 尚未确认的动作（等待领取、已派出、可能已执行但回执丢失） */
  unconfirmed: WorldObservation[]
}

/* ==========================================================================
 * Conversation · 聊天区
 * ========================================================================== */

export type ActionKind = 'respond' | 'negotiate' | 'decline' | 'wait' | 'proactive_contact'

/** 主动联系的意图分类。措辞由角色语音包提供，引擎不含具体台词。 */
export type ProactiveIntent =
  | 'idle_check_in'
  | 'promise_reminder'
  | 'life_update'
  | 'story_followup'
  | 'boundary_pushback'

export interface BehaviorDecision {
  action: ActionKind
  scores: Record<ActionKind, number>
  rationale: string[]
  /** 给 Provider 的措辞风格提示（不是硬性指令） */
  responseStyle: string
  /** 主动联系的意图；措辞由角色语音包渲染 */
  proactiveIntent: ProactiveIntent | null
  /** 主动联系时生成待发送消息；默认不推送到任何外部平台 */
  proactiveMessage: string | null
  /** wait/主动联系时的下一个动作时间点 */
  nextActionSim: number | null
}

export interface RejectedProposal {
  proposal: StateProposal
  decision: PolicyDecision
}

export interface Usage {
  promptTokens: number
  completionTokens: number
}

/* ==========================================================================
 * LLM Provider 抽象
 * ========================================================================== */

export interface LLMMessage {
  role: 'user' | 'assistant'
  content: string
    /** Transient image inputs for a vision call. Never put these in conversation history. */
    imageDataUrls?: readonly string[]
}

export interface LLMRequest {
    /** Optional transport callback for model content chunks; never part of the prompt. */
    onTextDelta?: (text: string) => void
  system: string
  messages: LLMMessage[]
  temperature: number
  maxTokens: number
  /** 结构化输出：Provider 必须返回 JSON 文本 */
  jsonMode: boolean
  /** 传输层的附加信息（不进入提示词），例如场景标记、审计标签 */
  meta?: Record<string, unknown>
}

export interface LLMResponse {
  text: string
  provider: string
  model: string
  usage: Usage | null
  latencyMs: number
  /** 服务端结束原因（诊断用，Mock 为 'stop'） */
  finishReason?: string | null
  /** 思考型模型可能把内容放在 reasoning_content 里；这里记录其长度，便于诊断空回复 */
  reasoningChars?: number
  /** Reasoning text itself (capped), for the owner console's thought trace; never sent back to the model */
  reasoningText?: string
}

export interface LLMProvider {
  readonly name: string
  readonly model: string
    readonly acceptsImageInput?: boolean
  complete(request: LLMRequest): Promise<LLMResponse>
  /** Optional non-secret settings (endpoint, request options) shown by the owner console. */
  describe?(): Record<string, unknown>
}
