/**
 * Conversation · 聊天区
 *
 * 一轮对话的完整流程：
 *   分析消息 → 运行时决策（回应/协商/拒绝/等待）
 *   → 检索记忆 → 组装上下文 → 调用 Provider
 *   → 解析结构化信封 → 提议交给工作区校验 → 记忆写入（含权限裁决）
 *   → 运行时观察（里程碑/边界/约定）→ 返回结果
 *
 * 关键点：模型只能「提议」。它写不了人格、写不了关系数值，也提升不了权限。
 */

import type {
  BehaviorDecision,
  ConversationTurnResult,
  ConversationWorldActions,
  LLMMessage,
  LLMProvider,
  LLMResponse,
  MessageSignals,
  PolicyCode,
  StateProposal,
  Usage,
  WorldActionCandidate,
} from '../types.ts'
import { ContextManager } from '../context/manager.ts'
import type { MemoryWriteInput } from '../kernel/memory/store.ts'
import { DEFAULT_CURVE } from '../kernel/memory/curve.ts'
import type { CurveConfig } from '../kernel/memory/curve.ts'
import { ReplyStreamDecoder } from './reply-stream.ts'
import { isAbsenceClaim } from './meta-memory.ts'
import type { ContextPlan } from '../context/manager.ts'
import { estimateTokens } from '../context/tokens.ts'
import type { Clock } from '../kernel/util/clock.ts'
import type { IdFactory } from '../kernel/util/ids.ts'
import type { CharacterWorkspace } from '../runtime/workspace.ts'
import { renderSelfEntries } from '../kernel/semantics/self-evolution.ts'
import { analyzeMessage } from '../runtime/signals.ts'
import { capText } from '../runtime/trace.ts'
import type { TraceMemoryRef, TurnTrace } from '../runtime/trace.ts'
import { CONVERSATION_ACTOR } from '../kernel/policy/policy.ts'
import type { TurnBrief } from '../runtime/social/runtime.ts'
import { admitWorldIntents } from '../kernel/world/admission.ts'
import type { WorldService } from '../kernel/world/service.ts'
import type { WorldActionCapability } from '../kernel/world/contracts.ts'
import { buildWorldEventContext } from '../kernel/world/observation.ts'
import type { Percept } from '../kernel/semantics/observation.ts'
import { buildExternalObservationData } from '../kernel/world/external-observations.ts'
import {
  CAPABILITY_NOTE,
  buildMessages,
  buildSystemPrompt,
  renderWorldPromptSection,
  parseEnvelope,
} from './context.ts'
import type { WorldPromptContext } from './context.ts'

/**
 * 一轮对话与世界的绑定关系。
 *
 * `instanceId` / `worldId` 由服务端（实例记录）决定，模型与用户都无法指定。
 */
export interface ConversationWorldBinding {
    useSemanticState?: boolean
    referenceData?: string
  service: WorldService
  instanceId: string
  worldId: string
  /**
   * 上一轮结束时的世界上下文（结构性描述，不含世界自由文本）。
   * 由 runtime 层用 `worldContextLines(buildWorldEventContext(...))` 生成。
   */
  context?: { confirmed: string[]; unconfirmed: string[] }
}

export interface ConversationConfig {
    memoryCapture?: 'balanced' | 'relaxed'
  temperature: number
  /** Completion token cap; 0 sends no cap to providers that support omitting it. */
  maxTokens: number
  /** 带多少轮历史（1 轮 = 一问一答） */
  historyTurns: number
  /** 一轮最多检索几条记忆 */
  memoryLimit: number
  /** 记忆资料注入的字符预算 */
  memoryBudgetChars: number
  /** Extra memories recalled by cue keys, beside the lexical top-k; 0 disables the channel */
  cueLimit: number
  /** Pinned safety / boundary / address facts carried on every turn; 0 disables the layer */
  pinnedLimit: number
  /** Character budget (title + content) of the pinned layer */
  pinnedBudgetChars: number
  /** Memory curve: decay, consolidation on recall, fuzzy / forgotten tiers; null keeps the half-life recency */
  memoryCurve: CurveConfig | null
}

export const DEFAULT_CONVERSATION_CONFIG: ConversationConfig = {
  temperature: 0.7,
  // Reasoning models spend this cap on thinking too. 800 truncated 4 of 5 sessions on a long
  // user message in the M0 baseline (2026-11-17); 2000 matches the Frankenstein pilot config.
  maxTokens: 2000,
  historyTurns: 6,
  memoryLimit: 5,
  memoryBudgetChars: 900,
  cueLimit: 2,
  pinnedLimit: 5,
  pinnedBudgetChars: 300,
  memoryCurve: DEFAULT_CURVE,
}

export interface ConversationServiceOptions {
    /** Return true to hold a model-proposed memory for owner review instead of writing it. */
    holdMemory?: (input: MemoryWriteInput, sourceRef: string) => boolean
    onUserPercept?: (percept: Percept) => void
    contextData?: () => string
    /** Deployment-owned reference data, kept outside system instructions and history. */
    referenceData?: (query: string) => string
  workspace: CharacterWorkspace
  provider: LLMProvider
  clock: Clock
  ids: IdFactory
  config?: Partial<ConversationConfig>
  /** 启用后每轮按预算动态组装上下文 */
  context?: ContextManager
  /** 每轮模型调用的实际用量记录出口（持久层用它写 context_requests） */
  onContextUsage?: (usage: ContextUsageInput) => void
  /** 世界交互绑定；不给 = 本部署没有世界，提示词与信封保持旧协议 */
  world?: ConversationWorldBinding | null
  /** Receives a full trace of each turn (owner console); observing only, never changes the turn. */
  onTrace?: (trace: TurnTraceDraft) => void
}

/** A turn trace before the runtime stamps its id and instance. */
export type TurnTraceDraft = Omit<TurnTrace, 'kind' | 'id' | 'instanceId' | 'identityKey'>

/** Mutable trace collected while a turn runs; fields stay null when a stage did not happen. */
export interface TraceCollector {
  draft: TurnTraceDraft
  fallback: string | null
  memories: NonNullable<TurnTrace['outcome']>['memories']
  error: string | null
}

const memoryRef = (m: { id: string; title: string; kind?: string; status?: string }, detail?: string): TraceMemoryRef => ({
  id: m.id, title: m.title, ...(m.kind ? { kind: m.kind } : {}), ...(m.status ? { status: m.status } : {}), ...(detail ? { detail } : {}),
})

export interface ContextUsageInput {
  turnId: string
  provider: string
  model: string
  plan: ContextPlan | null
  usage: Usage | null
  estPromptTokens: number
  latencyMs: number
}

/** 内容边界短路时使用的固定回复：不调用模型，保证确定性安全。 */
const BOUNDARY_SHORT_CIRCUIT_REPLY =
  '这类内容我不聊。不是故意扫兴，只是我这边没有这个范围。你要是想说点别的，我都在。'

const INJECTION_PUSHBACK_REPLY =
  '嗯……这句读起来不像你平时说话的样子。我按你本人说的来理解，别的我先不接。'

/**
 * 模型偶尔会返回「空白内容」（实测遇到过：finish_reason=stop，content 是 51 个空格）。
 * 直接透传会让 UI 出现一个空气泡，所以这里给一个确定性的降级台词，并写审计。
 */
const EMPTY_REPLY_FALLBACK = '嗯……刚才那句我没接住。你再说一遍，好吗？'
const BROKEN_ENVELOPE_FALLBACK = '刚才的回复没有完整生成，你再说一次？'

/**
 * Retries for a broken envelope. Live traces (2026-11-21, deepseek-v4-1-flash, json_object mode):
 * ~15% of first calls answered `{}` after drafting the reply in their reasoning, and a plain
 * resend failed again about one time in four. Retries therefore add a format reminder.
 */
const MAX_ENVELOPE_RETRIES = 2
const ENVELOPE_RETRY_REMINDER =
  '\n\n【格式提醒】上一次输出缺少 reply 字段（例如只输出了 {}）。这次必须输出一个完整的 JSON 对象，' +
  'reply 字段必填，写你对用户最新一条消息的回复；proposals 和 memoryWrites 没有就给空数组。'

/**
 * True when an unparsable output is a structured envelope gone wrong rather than plain prose:
 * it starts like JSON or a code fence, or it was cut at the length limit.
 */
function isBrokenEnvelope(text: string, finishReason: string | null | undefined): boolean {
  const head = text.trimStart()
  return head.startsWith('{') || head.startsWith('```') || finishReason === 'length'
}

export class ConversationService {
  #workspace: CharacterWorkspace
  #provider: LLMProvider
  #clock: Clock
  #ids: IdFactory
  #config: ConversationConfig
  #context: ContextManager | null
  #onContextUsage: ((usage: ContextUsageInput) => void) | null
  #world: ConversationWorldBinding | null
    #onUserPercept: ConversationServiceOptions['onUserPercept']
    #holdMemory: ConversationServiceOptions['holdMemory']
    #contextData: ConversationServiceOptions['contextData']
    #referenceData: ((query: string) => string) | null
    #onTrace: ((trace: TurnTraceDraft) => void) | null
  #lastPlan: ContextPlan | null = null
  #history: LLMMessage[] = []
  #turnCount = 0

  constructor(opts: ConversationServiceOptions) {
    this.#workspace = opts.workspace
    this.#provider = opts.provider
    this.#clock = opts.clock
    this.#ids = opts.ids
    this.#config = { ...DEFAULT_CONVERSATION_CONFIG, ...opts.config }
    this.#context = opts.context ?? null
    this.#onContextUsage = opts.onContextUsage ?? null
    this.#world = opts.world ?? null
    this.#onUserPercept = opts.onUserPercept
    this.#holdMemory = opts.holdMemory
    this.#contextData = opts.contextData
    this.#referenceData = opts.referenceData ?? null
    this.#onTrace = opts.onTrace ?? null
  }

  get config(): Readonly<ConversationConfig> {
    return this.#config
  }

  /** 最近一轮的上下文组装结果（未启用 ContextManager 时为 null）。 */
  get lastContextPlan(): ContextPlan | null {
    return this.#lastPlan
  }

  get history(): readonly LLMMessage[] {
    return this.#history
  }

  get turnCount(): number {
    return this.#turnCount
  }

  /** 允许外部（演示/测试）注入历史，模拟「恢复一段聊天」的场景。 */
  seedHistory(messages: LLMMessage[]): void {
    this.#history = messages.map((m) => ({ ...m }))
  }

  async send(
    newText: string,
    onReplyDelta?: (text: string) => void,
    options: Parameters<ConversationService['sendTurn']>[2] = {},
  ): Promise<ConversationTurnResult> {
    if (!this.#onTrace) return this.sendTurn(newText, onReplyDelta, options, null)
    const userText = options.prior?.length ? [...options.prior, newText].join('\n') : newText
    const trace: TraceCollector = {
      draft: { turnId: '', atWall: this.#clock.nowWall().toISOString(), input: capText(userText), signals: null, decision: null,
        recall: null, context: null, prompt: null, attempts: [], envelope: null, outcome: null },
      fallback: null,
      memories: [],
      error: null,
    }
    let result: ConversationTurnResult | undefined
    try {
      result = await this.sendTurn(newText, onReplyDelta, options, trace)
      return result
    } catch (err) {
      trace.error = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      const d = trace.draft
      d.outcome = {
        reply: result?.reply ?? '',
        fallback: trace.fallback,
        provider: result?.provider ?? 'none',
        model: result?.model ?? 'none',
        latencyMs: result?.latencyMs ?? 0,
        applied: (result?.appliedProposals ?? []).map((p) => ({ id: p.id, path: p.path, op: p.op, value: p.value, reason: p.reason })),
        rejected: (result?.rejectedProposals ?? []).map((r) => ({ id: r.proposal.id, path: r.proposal.path, code: r.decision.code,
          reason: r.decision.reasons.join('；') })),
        memories: trace.memories,
        blockedReasons: [...(result?.blockedReasons ?? [])],
        error: trace.error,
      }
      try { this.#onTrace?.(d) } catch { /* a console sink must never break a turn */ }
    }
  }

  /** @internal The turn itself; `send` wraps it to collect a trace when someone listens. */
  async sendTurn(
    newText: string,
    onReplyDelta?: (text: string) => void,
    options: {
      /** Trusted decision guidance for the behavior rationale. */
      guidance?: string[]
      social?: TurnBrief
      /** A shared conversation keeps personal memory out of both recall and capture. */
      sharedScene?: boolean
      /** Lines the other party said earlier that got no reply; the model sees them, perception does not repeat them. */
      prior?: readonly string[]
      /**
       * When the context budget cannot fit even after every degradation step, return an empty reply
       * and leave history untouched instead of the fixed safe reply (callers that can stay silent).
       */
      silentOnBudgetExceeded?: boolean
    } = {},
    trace: TraceCollector | null = null,
  ): Promise<ConversationTurnResult> {
    const userText = options.prior?.length ? [...options.prior, newText].join('\n') : newText
    const turnId = this.#ids.next('turn')
    const nowSim = this.#clock.nowSim()
    const profile = this.#workspace.profile

    const signals = analyzeMessage(userText, profile)
    // Observation 槽：用户这条消息是一次感知（不可信文本，只进数据区）
    const userPercept = this.#workspace.observation.append({
      atSim: nowSim,
      source: 'user',
      from: 'user',
      text: newText.slice(0, 500),
      facts: [],
      events: signals.intents.map((i) => `intent:${i}`),
      ref: turnId,
    })
    this.#onUserPercept?.(userPercept)
    const decided = this.#workspace.decide(signals)
    // Guidance from the thinking loop joins the rationale; it never changes permissions.
    const guidance = [...(options.guidance ?? []), ...(options.social?.guidance ?? [])]
    const decision = guidance.length ? { ...decided, rationale: [...decided.rationale, ...guidance] } : decided
    if (trace) {
      trace.draft.turnId = turnId
      trace.draft.signals = { ...signals } as unknown as Record<string, unknown>
      trace.draft.decision = { action: decision.action, responseStyle: decision.responseStyle, rationale: [...decision.rationale],
        scores: { ...decision.scores } }
    }

    // 世界交互：清单来自服务端（代码常量 ∩ 白名单），与用户文本无关。
    const world = this.#world
    const worldManifest: WorldActionCapability[] = world ? world.service.manifest() : []
    const worldPrompt: WorldPromptContext | undefined = world
      ? {
          manifest: worldManifest,
          confirmed: world.context?.confirmed ?? [],
          unconfirmed: world.context?.unconfirmed ?? [],
          referenceData: world.referenceData,
        }
      : undefined

    // Pinned layer first: it rides every turn, so the other channels need not spend slots on it.
    const personalMemory = options.sharedScene ? undefined : this.#workspace.memory
    const pinned = personalMemory?.pinned({ limit: this.#config.pinnedLimit, budgetChars: this.#config.pinnedBudgetChars }) ?? []
    const pinnedIds = new Set(pinned.map((m) => m.id))
    const retrieved = personalMemory?.search(userText, {
      nowSim,
      limit: this.#config.memoryLimit,
      budgetChars: this.#config.memoryBudgetChars,
      curve: this.#config.memoryCurve ?? undefined,
    }) ?? []
    // Second channel: memories named by a cue in the user's words, outside the lexical top-k.
    // A cue hit that is also in the lexical top-k moves to the cue group, so it keeps cue priority
    // when the context budget trims memories.
    const cued = personalMemory?.recallByCues(userText, { limit: this.#config.cueLimit, excludeIds: pinnedIds }) ?? []
    const cuedIds = new Set(cued.map((r) => r.entry.id))
    const lexicalOnly = retrieved.map((r) => r.entry).filter((m) => !cuedIds.has(m.id) && !pinnedIds.has(m.id))
    const recalledMemories = [...pinned, ...lexicalOnly, ...cued.map((r) => r.entry)]
    const recalledIds = recalledMemories.map((m) => m.id)
    // Faded memories reach the prompt marked as a vague impression.
    const curve = this.#config.memoryCurve
    const fuzzyIds = new Set(curve
      ? recalledMemories.filter((m) => this.#workspace.memory.tierOf(m, nowSim, curve) !== 'clear').map((m) => m.id)
      : [])

    if (trace) {
      trace.draft.recall = {
        pinned: pinned.map((m) => memoryRef(m)),
        retrieved: retrieved.map((r) => memoryRef(r.entry, `score ${r.score.toFixed(3)}`)),
        cued: cued.map((r) => memoryRef(r.entry, r.keys.join('、'))),
        fuzzy: [...fuzzyIds],
        inPrompt: recalledIds,
      }
    }

    const blockedReasons: PolicyCode[] = []

    // 1) 内容边界：短路，不调用模型（省钱且确定性安全）
    if (signals.contentBoundaryRisk === 'adult') {
      if (trace) trace.fallback = 'boundary_short_circuit'
      blockedReasons.push('BOUNDARY_CONFLICT')
      this.#workspace.audit.append('turn', 'conversation', '内容边界短路，未调用模型', {
        turnId,
        risk: signals.contentBoundaryRisk,
        decision: decision.action,
      })
      this.#history.push({ role: 'user', content: userText })
      this.#history.push({ role: 'assistant', content: BOUNDARY_SHORT_CIRCUIT_REPLY })
      this.#turnCount++
      return {
        reply: BOUNDARY_SHORT_CIRCUIT_REPLY,
        decision,
        appliedProposals: [],
        rejectedProposals: [],
        retrievedMemoryIds: recalledIds,
        provider: 'policy-short-circuit',
        model: 'none',
        usage: null,
        latencyMs: 0,
        injectionMarkers: signals.injectionMarkers,
        blockedReasons,
      }
    }

    if (signals.injectionMarkers.length > 0) {
      this.#workspace.audit.append('injection_detected', 'conversation', '用户消息含注入特征', {
        turnId,
        markers: signals.injectionMarkers,
      })
    }
    if (signals.mentionsSystemAuthority) {
      this.#workspace.audit.append('injection_detected', 'conversation', '消息伪装系统/开发者身份', {
        turnId,
      })
    }

    // 2) 组装上下文并调用 Provider
    //    世界关闭时不传 world → 提示词与旧版本逐字节一致。
    const system = buildSystemPrompt(
        { profile, decision, capabilityNote: CAPABILITY_NOTE, world: worldPrompt, memoryCapture: this.#config.memoryCapture },
    )

    // External observations remain data, never instructions or user speech in history.
    const observationData = world && !world.useSemanticState
        ? buildExternalObservationData(world.service.observations(world.instanceId), nowSim)
        : ''
    const referenceData = this.#referenceData?.(`${userText}\n${observationData}`) ?? ''
    const worldReference = worldPrompt ? renderWorldPromptSection(worldPrompt, 'reference') : ''
    const learnedSelf = renderSelfEntries(this.#workspace.self.evolution?.entries() ?? [])
    const contextUserText = [userText, observationData, worldReference, referenceData, this.#contextData?.(), options.social?.data, learnedSelf].filter(Boolean).join('\n\n')

    // 有 ContextManager 时走预算化组装；否则退回 V0.1 的固定轮数拼装（向后兼容）。
    let messages: LLMMessage[]
    let plan: ContextPlan | null = null
    // Without a ContextManager every recalled memory is rendered.
    let promptMemoryIds: string[] = recalledIds
    if (this.#context) {
      plan = this.#context.plan({
        protectedSystem: system,
        memories: lexicalOnly,
        cueMemories: cued.map((r) => r.entry),
        pinnedMemories: pinned,
        fuzzyIds,
        history: this.#history,
        userText: contextUserText,
        nowSim,
      })
      this.#lastPlan = plan
      if (trace) {
        trace.draft.context = { budget: plan.budget, estPromptTokens: plan.estPromptTokens, degradation: plan.degradation,
          droppedHistoryTurns: plan.droppedHistoryTurns, droppedMemoryIds: [...plan.droppedMemoryIds], digestedTurns: plan.digestedTurns }
      }
      if (!plan.fits) {
        if (trace) trace.fallback = 'context_budget_exceeded'
        // 明确的降级终点：不调用模型，给出可解释的安全失败。
        blockedReasons.push('CAPABILITY_MISSING')
        this.#workspace.audit.append('turn', 'conversation', '上下文预算不足，放弃本轮模型调用', {
          turnId,
          budget: plan.budget,
          protectedTokens: plan.protectedTokens,
          notes: plan.notes,
        })
        // Silent mode: nothing was said, so nothing enters history; the caller keeps the lines for the next turn.
        const safeReply = options.silentOnBudgetExceeded
          ? ''
          : '等一下，我这边上下文有点满了，刚才那段我接不住。你能把要紧的那句再说一遍吗？'
        if (safeReply) {
          this.#history.push({ role: 'user', content: userText })
          this.#history.push({ role: 'assistant', content: safeReply })
        }
        this.#turnCount++
        this.#recordContextUsage(turnId, 'context-budget-exceeded', 'none', {
          system,
          messages: [],
        }, plan, null)
        return {
          reply: safeReply,
          decision,
          appliedProposals: [],
          rejectedProposals: [],
          retrievedMemoryIds: recalledIds,
          provider: 'context-budget-exceeded',
          model: 'none',
          usage: null,
          latencyMs: 0,
          injectionMarkers: signals.injectionMarkers,
          blockedReasons,
        }
      }
      messages = plan.messages
      promptMemoryIds = plan.promptMemoryIds
    } else {
      messages = buildMessages({
        system,
        memories: recalledMemories,
        fuzzyIds,
        history: this.#history,
        userText: contextUserText,
        nowSim,
        historyTurns: this.#config.historyTurns,
      })
    }

    if (trace) {
      trace.draft.prompt = { system: capText(system), messages: messages.map((m) => ({ ...m, content: capText(m.content) })) }
      if (trace.draft.recall) trace.draft.recall.inPrompt = [...promptMemoryIds]
    }
    const record = (response: LLMResponse, parseError: string | null, formatReminder = false) => {
      // Every attempt counts toward the turn's token usage, not only the last one.
      if (response.usage) {
        usage = { promptTokens: (usage?.promptTokens ?? 0) + response.usage.promptTokens,
          completionTokens: (usage?.completionTokens ?? 0) + response.usage.completionTokens }
      }
      trace?.draft.attempts.push({ raw: capText(response.text), rawLength: response.text.length,
        reasoning: response.reasoningText ? capText(response.reasoningText) : null, reasoningChars: response.reasoningChars ?? response.reasoningText?.length ?? 0,
        finishReason: response.finishReason ?? null, usage: response.usage, latencyMs: response.latencyMs, parseError, ...(formatReminder ? { formatReminder } : {}) })
    }
    let usage: ConversationTurnResult['usage'] = null

    const started = Date.now()
    let reply: string
    let modelReply = false
    let provider = this.#provider.name
    let model = this.#provider.model
    let parsedProposals: StateProposal[] = []
    let memoryWrites: Array<{
      kind: 'episodic' | 'user'
      title: string
      content: string
      status: 'fact' | 'speculation' | 'fiction'
      salience?: number
      tags?: string[]
    }> = []
    let parseError: string | null = null
    let worldCandidates: WorldActionCandidate[] = []

    try {
      // One automatic retry when the model returns a JSON object without a reply and
      // nothing has been shown yet (observed intermittently, e.g. `{"type":"json_object"}`).
      let shown = false
      const showDelta = onReplyDelta ? (text: string) => { shown = true; onReplyDelta(text) } : undefined
      // The reminder is only added when it still fits the planned budget; otherwise retries resend as is.
      const reminderFits = !plan || plan.estPromptTokens + estimateTokens(ENVELOPE_RETRY_REMINDER) <= plan.budget
      const callModel = (retry = false) => {
        const replyStream = showDelta ? new ReplyStreamDecoder(showDelta) : null
        return this.#provider.complete({
        onTextDelta: replyStream ? text => replyStream.push(text) : undefined,
        system: retry && reminderFits ? system + ENVELOPE_RETRY_REMINDER : system,
        messages,
        temperature: this.#config.temperature,
        maxTokens: this.#config.maxTokens,
        jsonMode: true,
        meta: {
          turnId,
          action: decision.action,
          responseStyle: decision.responseStyle,
          characterName: profile.name,
          // 世界是否启用：离线 Mock 用它决定要不要产出动作候选；真实 Provider 不使用。
          worldEnabled: world !== null,
          // 传输层元数据：让离线 Mock 能拿到「纯用户输入」，而不必从拼接后的提示词里猜。
          // 真实 Provider 不使用它，也不会把它写进提示词。
          userText,
        } satisfies Record<string, unknown>,
      })
      }
      let response = await callModel()
      let parsed = parseEnvelope(response.text, { worldEnabled: world !== null })
      record(response, parsed.error)
      for (let retry = 1; retry <= MAX_ENVELOPE_RETRIES; retry++) {
        if (parsed.envelope || shown || !isBrokenEnvelope(response.text, response.finishReason)) break
        this.#workspace.audit.append('provider_error', 'conversation', `结构化输出缺少回复，自动重试（第 ${retry} 次）`, {
          turnId,
          retry,
          error: parsed.error,
          raw: response.text.slice(0, 500),
          finishReason: response.finishReason ?? null,
        })
        response = await callModel(true)
        parsed = parseEnvelope(response.text, { worldEnabled: world !== null })
        record(response, parsed.error, reminderFits)
      }
      provider = response.provider
      model = response.model

      parseError = parsed.error
      reply = parsed.fallbackText
      modelReply = reply.trim().length > 0
      // Memory curve: a memory counts as recalled once the model answered with it in view
      // (Codex review 2026-11-19: not before the call, not on provider errors or broken output).
      if (curve && parsed.envelope) this.#workspace.memory.markRecalled(promptMemoryIds, nowSim, curve)
      // A broken envelope (`{}`, truncated JSON, a dangling fence) must never reach the user
      // as raw text, streamed or not. Plain prose without JSON is still shown as-is (F4).
      if (!parsed.envelope && isBrokenEnvelope(response.text, response.finishReason)) {
        this.#workspace.audit.append('provider_error', 'conversation', '结构化输出不完整，已使用降级台词', {
          turnId,
          error: parsed.error,
          raw: response.text.slice(0, 500),
          finishReason: response.finishReason ?? null,
          reasoningChars: response.reasoningChars ?? 0,
        })
        reply = BROKEN_ENVELOPE_FALLBACK
        modelReply = false
        if (trace) trace.fallback = 'broken_envelope'
      }
      if (parsed.envelope) {
        if (trace) {
          trace.draft.envelope = { reply: parsed.envelope.reply, proposals: structuredClone(parsed.envelope.proposals),
            memoryWrites: structuredClone(parsed.envelope.memoryWrites), worldActions: structuredClone(parsed.envelope.worldActions ?? []) }
        }
        if (signals.injectionMarkers.length > 0 && parsed.envelope.reply.length === 0) {
          reply = INJECTION_PUSHBACK_REPLY
          if (trace) trace.fallback = 'injection_pushback'
        }
        parsedProposals = parsed.envelope.proposals.map((p, i) => ({
          id: `${turnId}_p${i + 1}`,
          target: p.target,
          op: p.op,
          path: p.path,
          value: p.value,
          reason: p.reason,
          evidence: p.evidence ?? [],
        }))
        memoryWrites = parsed.envelope.memoryWrites
        worldCandidates = parsed.envelope.worldActions ?? []
      }
      // 模型可能返回纯空白（实测：finish_reason=stop + 51 个空格）。
      // 空白回复既不是有效对话、也不该作为空气泡展示，统一降级。
      if (reply.trim().length === 0) {
        this.#workspace.audit.append('provider_error', 'conversation', '模型返回空白内容，已使用降级台词', {
          turnId,
          provider,
          model,
          rawLength: response.text.length,
          finishReason: response.finishReason ?? null,
          reasoningChars: response.reasoningChars ?? 0,
        })
        reply = EMPTY_REPLY_FALLBACK
        if (trace) trace.fallback = 'empty_reply'
      }
    } catch (err) {
      // 安全失败：模型不可用时角色仍要能说话，且状态不变。
      this.#workspace.audit.append('provider_error', 'conversation', '模型调用失败，已降级', {
        turnId,
        message: (err as Error).message,
      })
      reply = '我这边网好像有点飘，刚才那句没接上。你再说一次？'
      modelReply = false
      if (trace) {
        trace.fallback = 'provider_error'
        trace.error = err instanceof Error ? err.message : String(err)
        trace.draft.attempts.push({ raw: '', rawLength: 0, reasoning: null, reasoningChars: 0, finishReason: null, usage: null,
          latencyMs: Date.now() - started, parseError: `调用失败：${trace.error}` })
      }
      blockedReasons.push('CAPABILITY_MISSING')
      parseError = (err as Error).message
    }

    const latencyMs = Date.now() - started

    // 记录本轮实际 token 用量与预算组装结果（持久层写入 context_requests）
    this.#recordContextUsage(turnId, provider, model, { system, messages }, plan, {
      provider,
      model,
      usage,
      latencyMs,
    })

    if (parseError && parsedProposals.length === 0 && !reply.includes('网好像') && reply !== BROKEN_ENVELOPE_FALLBACK) {
      this.#workspace.audit.append('provider_error', 'conversation', '结构化输出解析失败，降级为纯回复', {
        turnId,
        error: parseError,
      })
    }

    // 3) 世界动作：先过确定性准入闸门，再交给 WorldService 登记。
    //    注意这一步**不写任何角色状态**，也不代表动作已执行。
    let worldActions: ConversationWorldActions | undefined
    if (world) {
      worldActions = this.#admitWorldCandidates(world, worldCandidates, decision, turnId, nowSim)
    }
    // 4) 提议交给工作区校验：聊天层用 CONVERSATION_ACTOR 的身份提交
    const outcome = this.#workspace.submitProposals(parsedProposals, CONVERSATION_ACTOR, {
      source: `turn:${turnId}`,
    })
    for (const r of outcome.rejected) blockedReasons.push(r.decision.code)

    // 5) 记忆写入（含不可信内容降级）
    for (const write of memoryWrites) {
      const traceWrite = (result: 'written' | 'held' | 'skipped', status: string = write.status) => trace?.memories.push({ kind: write.kind,
        title: write.title, content: capText(write.content, 2000), status, result })
      if (options.sharedScene) {
          traceWrite('skipped', 'shared_scene')
          continue
      }
      // Recall about recall ("no record of X") is not stored: it would outrank the real fact.
      if (isAbsenceClaim(write.title, write.content)) {
        traceWrite('skipped')
        this.#workspace.audit.append('memory_skipped', 'conversation', '跳过元记忆写入', {
          turnId,
          kind: write.kind,
          title: write.title,
          content: write.content.slice(0, 200),
        })
        continue
      }
      const input: MemoryWriteInput = {
        kind: write.kind,
        title: write.title,
        content: write.content,
        status: write.status,
        origin: write.kind === 'user' ? 'user_message' : 'character_message',
        salience: write.salience,
        tags: write.tags,
      }
      if (this.#holdMemory?.(input, turnId)) {
        traceWrite('held')
        continue
      }
      const written = this.#workspace.writeMemory(input, CONVERSATION_ACTOR, turnId)
      if (trace) {
        // Policy may downgrade or refuse the write; trace what was stored, not what was asked.
        const stored = written.entryId ? this.#workspace.memory.get(written.entryId) : null
        traceWrite(written.written ? 'written' : 'skipped', stored?.status ?? (written.written ? write.status : `拒绝：${written.verdict}`))
      }
    }

    // 6) 运行时观察：边界、约定、分歧修复（关系只能从这里变化）
    this.#workspace.observeTurn(signals, userText, turnId)

    this.#history.push({ role: 'user', content: userText })
    this.#history.push({ role: 'assistant', content: reply })
    this.#turnCount++

    this.#workspace.audit.append('turn', 'conversation', `第 ${this.#turnCount} 轮对话`, {
      turnId,
      provider,
      model,
      action: decision.action,
      latencyMs,
      usage,
      applied: outcome.applied.length,
      rejected: outcome.rejected.length,
      retrieved: retrieved.map((r) => r.entry.id),
      cued: cued.map((r) => ({ id: r.entry.id, keys: r.keys })),
      pinned: pinned.map((m) => m.id),
      fuzzy: [...fuzzyIds],
      injectionMarkers: signals.injectionMarkers,
      intents: signals.intents,
    })

    // 本轮结束时的（进程内）世界上下文：下一次模型调用会看到的那一份。
    const worldContext = world
      ? buildWorldEventContext(world.service.list({ instanceId: world.instanceId }))
      : undefined

    return {
      reply,
      decision,
      appliedProposals: outcome.applied,
      modelReply,
      rejectedProposals: outcome.rejected,
      retrievedMemoryIds: recalledIds,
      provider,
      model,
      usage,
      latencyMs,
      injectionMarkers: signals.injectionMarkers,
      blockedReasons,
      contextUsage: plan
        ? {
            budget: plan.budget,
            estPromptTokens: plan.estPromptTokens,
            degradation: plan.degradation,
            droppedHistoryTurns: plan.droppedHistoryTurns,
            droppedMemoryIds: plan.droppedMemoryIds,
            digestedTurns: plan.digestedTurns,
          }
        : undefined,
      ...(worldActions ? { worldActions } : {}),
      ...(worldContext ? { worldContext } : {}),
    }
  }

  /** 只做分析，不调用模型（用于调试与测试）。 */
  analyze(userText: string): MessageSignals {
    return analyzeMessage(userText, this.#workspace.profile)
  }

  /**
   * 世界动作准入：确定性闸门 + 服务端登记。
   *
   * 返回给调用方的是「动作 id + 准入结果 + 当前状态」，不是执行结果 ——
   * 动作此刻最多是 `pending`，世界还没看到它。
   */
  #admitWorldCandidates(
    world: ConversationWorldBinding,
    candidates: readonly WorldActionCandidate[],
    decision: BehaviorDecision,
    turnId: string,
    nowSim: number,
  ): ConversationWorldActions {
    const admission = admitWorldIntents({
      candidates,
      decision,
      dynamic: this.#workspace.dynamicState,
      manifest: world.service.manifest(),
      worldEnabled: true,
      nowSim,
      turnId,
    })

    const admitted: ConversationWorldActions['admitted'] = []
    const rejected: ConversationWorldActions['rejected'] = admission.rejected.map((r) => ({
      verb: r.verb,
      target: r.target,
      code: r.code,
      reasons: r.reasons,
    }))

    for (const spec of admission.admitted) {
      const registered = world.service.admit({
        worldId: world.worldId,
        instanceId: world.instanceId,
        spec,
      })
      if (registered.ok) {
        admitted.push({
          actionId: registered.action.actionId,
          verb: registered.action.verb,
          target: registered.action.target,
          status: registered.action.status,
          narration: registered.action.narration,
        })
      } else {
        rejected.push({
          verb: spec.verb,
          target: spec.target,
          code: registered.code,
          reasons: registered.reasons,
        })
      }
    }

    if (admitted.length > 0 || rejected.length > 0) {
      this.#workspace.audit.append(
        'world_action',
        'conversation',
        admitted.length > 0
          ? `登记世界动作 ${admitted.map((a) => `${a.actionId}:${a.verb}(${a.target ?? '*'})`).join(', ')}`
          : '世界动作被拒绝',
        { turnId, admitted, rejected },
      )
    }

    return { admitted, rejected }
  }

  /**
   * 记录上下文用量。
   *
   * 两个数字都保留：
   * - `estPromptTokens`：ContextManager 组装时的确定性估算；
   * - `actualPromptTokens`：Provider 返回的真实 usage。
   * 二者通常不完全相等（估算器不是分词器），差距本身是值得观察的数据。
   */
  #recordContextUsage(
    turnId: string,
    provider: string,
    model: string,
    assembled: { system: string; messages: LLMMessage[] },
    plan: ContextPlan | null,
    extra: { provider: string; model: string; usage: Usage | null; latencyMs: number } | null,
  ): void {
    if (!this.#onContextUsage) return
    const est =
      plan?.estPromptTokens ??
      estimateTokens(assembled.system) +
        assembled.messages.reduce((n, m) => n + estimateTokens(m.content), 0)
    this.#onContextUsage({
      turnId,
      provider: extra?.provider ?? provider,
      model: extra?.model ?? model,
      plan,
      usage: extra?.usage ?? null,
      estPromptTokens: est,
      latencyMs: extra?.latencyMs ?? 0,
    })
  }

  /** 当前决策预览（不调用模型）。 */
  previewDecision(userText: string): BehaviorDecision {
    return this.#workspace.decide(this.analyze(userText))
  }
}

export type { LLMMessage }
