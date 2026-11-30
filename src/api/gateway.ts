/**
 * CharacterLife API Gateway —— 平台消息的统一入口。
 *
 * 所有外部消息都必须经过这里，平台适配器拿不到数据库，也拿不到 workspace。
 *
 * 负责（按顺序）：
 *   1. 协议解析（交给 adapter）
 *   2. 幂等去重（platform + message_id 唯一）
 *   3. 每身份限流
 *   4. 身份 → 角色实例（首次接触自动创建）
 *   5. 每实例互斥锁（多平台并发不会互相覆盖状态）
 *   6. 指令拦截（不走模型）
 *   7. 待发送的主动消息作为「资料」并入下一轮，或按能力主动推送
 *   8. 调用角色引擎，持久化快照，再交回 adapter 发送
 */

import type {
  MessageDeliveryResult,
  NormalizedMessage,
  OutboundMessage,
  PlatformAdapter,
  PlatformIdentity,
} from '../adapters/protocol.ts'
import type { PlatformStore } from '../persistence/platform-store.ts'
import type { IdentityService } from '../identity/identity-service.ts'
import type { InstanceRuntime, InstanceRuntimeManager } from '../runtime/instance-runtime.ts'
import { socialSpeaker } from '../runtime/instance-runtime.ts'
import type { SpeakerInfo } from '../runtime/social/extractor.ts'
import type { Clock } from '../kernel/util/clock.ts'
import { handleCommand, isSupportedCommand } from './commands.ts'
import { BUDGET_GUIDANCE, CONDUCT_RULE, ConductGroups } from '../kernel/conduct/index.ts'
import type { ConductDecision } from '../kernel/conduct/index.ts'

export type InboundStatus =
  | 'replied'
  | 'command'
  | 'ignored'
  | 'duplicate'
  | 'rejected'
  | 'rate_limited'
  | 'delivery_failed'

export interface InboundOutcome {
    modelReply?: boolean
  status: InboundStatus
  platform: string
  platformMessageId: string | null
  instanceId: string | null
  sessionId: string | null
  reply: string | null
  delivery: MessageDeliveryResult | null
  reason: string | null
  /** 本轮实际 token 用量（来自 Provider），OpenAI 兼容层会透传 */
  usage: { promptTokens: number; completionTokens: number } | null
}

export interface GatewayOptions {
    conduct?: boolean
  platformStore: PlatformStore
  identityService: IdentityService
  runtimeManager: InstanceRuntimeManager
  clock: Clock
  /** 每个身份在窗口内的最大消息数（默认 20 / 60s） */
  rateLimit?: { windowMs?: number; maxPerWindow?: number }
  /** 一轮对话最多并入多少条未发出的主动消息（默认 3） */
  maxNotices?: number
  nowIso?: () => string
  /** 绑定码目标平台名（默认 sillytavern） */
  bindTargetPlatform?: string
}

class FixedWindowLimiter {
  #windowMs: number
  #max: number
  #buckets = new Map<string, { count: number; resetAt: number }>()

  constructor(windowMs: number, max: number) {
    this.#windowMs = windowMs
    this.#max = max
  }

  check(key: string, now: number): { allowed: boolean; retryAfterMs: number } {
    const bucket = this.#buckets.get(key)
    if (!bucket || now >= bucket.resetAt) {
      this.#buckets.set(key, { count: 1, resetAt: now + this.#windowMs })
      if (this.#buckets.size > 2000) {
        // 简单清理，避免无限增长
        for (const [k, v] of this.#buckets) if (now >= v.resetAt) this.#buckets.delete(k)
      }
      return { allowed: true, retryAfterMs: 0 }
    }
    if (bucket.count >= this.#max) {
      return { allowed: false, retryAfterMs: Math.max(0, bucket.resetAt - now) }
    }
    bucket.count++
    return { allowed: true, retryAfterMs: 0 }
  }
}

/** Scenes other people can read: group chats and guild channels. */
export function isSharedScene(scene: NormalizedMessage['scene']): boolean {
  return scene === 'group' || scene === 'guild'
}

export function identityKey(identity: PlatformIdentity): string {
  return `${identity.platform}:${identity.platformUserId}`
}

/**
 * Conversation thread of a message: one per person in private chat, one per person and group/guild.
 * History, sessions and unanswered lines follow the thread; long-term memory stays per person.
 */
export function threadKey(message: Pick<NormalizedMessage, 'identity' | 'scene' | 'sceneId'>): string {
  const key = identityKey(message.identity)
  return (message.scene === 'group' || message.scene === 'guild') && message.sceneId ? `${key}#${message.scene}:${message.sceneId}` : key
}

function auditConduct(runtime: InstanceRuntime, decision: ConductDecision): void {
    const { integrity, audit } = runtime.workspace
    const rule = integrity?.ensureRule('conduct', 'conduct.v1', CONDUCT_RULE)
    audit.append('decision', 'conduct', decision.action, { ...decision, ruleHash: rule?.ruleHash ?? null })
}

export class MessageGateway {
  #adapters = new Map<string, PlatformAdapter>()
  #opts: GatewayOptions
  #limiter: FixedWindowLimiter
    #conduct: ConductGroups | null

  constructor(opts: GatewayOptions) {
    this.#opts = opts
    this.#conduct = opts.conduct ? new ConductGroups() : null
    this.#limiter = new FixedWindowLimiter(opts.rateLimit?.windowMs ?? 60_000, opts.rateLimit?.maxPerWindow ?? 20)
  }

  registerAdapter(adapter: PlatformAdapter): void {
    this.#adapters.set(adapter.platform, adapter)
  }

  adapter(platform: string): PlatformAdapter | null {
    return this.#adapters.get(platform) ?? null
  }

  /** 从平台原始事件进入。 */
  async handleRaw(platform: string, raw: unknown): Promise<InboundOutcome> {
    const adapter = this.#adapters.get(platform)
    if (!adapter) return this.#reject(platform, null, 'NO_ADAPTER', null)
    let message: NormalizedMessage | null
    try {
      message = adapter.parseInbound(raw)
    } catch (err) {
      return this.#reject(platform, null, `PARSE_ERROR: ${(err as Error).message}`, null)
    }
    if (!message) {
      return {
        status: 'ignored',
        platform,
        platformMessageId: null,
        instanceId: null,
        sessionId: null,
        reply: null,
        delivery: null,
        reason: 'NOT_A_MESSAGE_EVENT',
        usage: null,
      }
    }
    return this.handleMessage(adapter, message)
  }

  /**
   * Idempotency and per-identity rate limit, for a message that is processed before `handleMessage`
   * (the thinking loop may end in silence and never reach it). Call `handleMessage` with
   * `preAdmitted` afterwards so the same message is not counted twice.
   */
  admit(message: NormalizedMessage): { ok: true } | { ok: false; status: 'duplicate' | 'rate_limited'; reason: string } {
    const { platformStore, clock } = this.#opts
    const nowIso = (this.#opts.nowIso ?? (() => clock.nowWall().toISOString()))()
    const first = platformStore.markProcessed({
      platform: message.platform,
      platformMessageId: message.platformMessageId,
      instanceId: null,
      status: 'processing',
      nowIso,
    })
    if (!first) return { ok: false, status: 'duplicate', reason: 'ALREADY_PROCESSED' }
    const limit = this.#limiter.check(identityKey(message.identity), Date.now())
    if (!limit.allowed) {
      platformStore.updateProcessedStatus(message.platform, message.platformMessageId, 'rate_limited')
      return { ok: false, status: 'rate_limited', reason: `RATE_LIMITED: retry after ${limit.retryAfterMs}ms` }
    }
    return { ok: true }
  }

  async handleMessage(
    adapter: PlatformAdapter,
    message: NormalizedMessage,
    extraNotices: string[] = [],
    onReplyDelta?: (text: string) => void,
    options: {
      /** Trusted decision guidance for the behavior rationale (no user-derived text). */
      guidance?: string[]
      /** Untrusted thinking conclusions, injected as data. */
      thoughtData?: string[]
      /** Idempotency and rate limit were already applied by `admit` (the thinking loop). */
      preAdmitted?: boolean
        /** IDs of every original message and verified quote in a merged OneBot batch. */
        conductEvidenceRefs?: readonly string[]
      /** Over the context budget: reply nothing (empty reply, no delivery) instead of the fixed safe reply. */
      silentOnBudgetExceeded?: boolean
      /** False when the text is not the person's own words (e.g. event-only thinking turns). */
      learnStyle?: boolean
      /** Recent lines of the shared scene (group transcript), injected as data. */
      sceneData?: string[]
      /** Recent public speakers from the listener, which already owns extraction for this message. */
      socialSpeakers?: SpeakerInfo[]
    } = {},
  ): Promise<InboundOutcome> {
    const { platformStore, identityService, runtimeManager, clock } = this.#opts
    const nowIso = (this.#opts.nowIso ?? (() => clock.nowWall().toISOString()))()
    const key = identityKey(message.identity)
    const thread = threadKey(message)

    if (!options.preAdmitted) {
    // 1) 幂等：同一条平台消息只处理一次
    const first = platformStore.markProcessed({
      platform: message.platform,
      platformMessageId: message.platformMessageId,
      instanceId: null,
      status: 'processing',
      nowIso,
    })
    if (!first) {
      return {
        status: 'duplicate',
        platform: message.platform,
        platformMessageId: message.platformMessageId,
        instanceId: null,
        sessionId: null,
        reply: null,
        delivery: null,
        reason: 'ALREADY_PROCESSED',
        usage: null,
      }
    }

    // 2) 限流（按平台身份，而不是全局）
    const limit = this.#limiter.check(key, Date.now())
    if (!limit.allowed) {
      platformStore.updateProcessedStatus(message.platform, message.platformMessageId, 'rate_limited')
      return {
        status: 'rate_limited',
        platform: message.platform,
        platformMessageId: message.platformMessageId,
        instanceId: null,
        sessionId: null,
        reply: null,
        delivery: null,
        reason: `RATE_LIMITED: retry after ${limit.retryAfterMs}ms`,
        usage: null,
      }
    }
    }

    let decision: ConductDecision | undefined
    if (this.#conduct && adapter.platform === 'onebot' && (message.scene === 'group' || message.scene === 'c2c')) {
        decision = this.#conduct.decide({
            scene: message.scene, messageId: message.platformMessageId, text: message.text,
            addressing: message.addressing, replyToMessageId: message.replyToMessageId,
            evidenceRefs: options.conductEvidenceRefs, command: isSupportedCommand(message.text),
        }, message.sceneId, key, clock.nowSim())
        if (decision.action === 'ignore') {
            const binding = platformStore.getBinding(message.platform, message.identity.platformUserId)
            if (binding) {
                const ignored = decision
                await runtimeManager.withLock(binding.instanceId, () => {
                    auditConduct(runtimeManager.get(binding.instanceId), ignored)
                })
            }
            platformStore.updateProcessedStatus(message.platform, message.platformMessageId, 'ignored')
            return {
                status: 'ignored', platform: message.platform, platformMessageId: message.platformMessageId,
                instanceId: binding?.instanceId ?? null, sessionId: null, reply: null, delivery: null,
                reason: decision.reasonCodes.join(','), usage: null,
            }
        }
    }

    // 3) 身份 → 实例
    const resolved = identityService.resolveOrCreate(
      message.platform,
      message.identity.platformUserId,
      message.identity.displayName,
    )
    const instanceId = resolved.instance.id

    const runtime = runtimeManager.get(instanceId)

    // 4) 每实例互斥：同一实例的多平台消息串行化
    const outcome = await runtimeManager.withLock(instanceId, async () => {
      if (decision) auditConduct(runtime, decision)
      const sessionId = runtimeManager.ensureSession(runtime, thread)
      const quiet = platformStore.isQuiet(message.platform, message.identity.platformUserId)

      // 4.1 指令
      const command = handleCommand(message.text, {
        runtime,
        instanceId,
        identity: message.identity,
        identityKey: thread,
        sessionId,
        runtimeManager,
        platformStore,
        identityService,
        nowIso: () => nowIso,
        bindTargetPlatform: this.#opts.bindTargetPlatform,
      })
      if (command.handled) {
        const outbound = this.#outbound(message, command.text, decision?.target)
        const delivery = await this.#deliver(adapter, outbound)
        runtimeManager.saveSnapshot(runtime)
        return { reply: command.text, sessionId: runtime.sessionIds.get(thread) ?? sessionId, delivery, status: 'command' as InboundStatus }
      }

      // 4.2 未能发出的主动消息：可用则主动推送一条，否则并入本轮作为资料
      // Pending messages are written for the person alone (private chat). In a shared scene they
      // would be pushed to the whole group or leak in as reply material, so they stay queued.
      const notices: string[] = []
      if (!quiet && !isSharedScene(message.scene)) {
        const pending = runtime.workspace.pendingMessages()
        if (pending.length > 0) {
          if (adapter.capabilities.proactive) {
            const [first] = runtime.workspace.drainPendingMessages()
            if (first) {
              await adapter.send({
                platform: message.platform,
                identity: message.identity,
                scene: message.scene,
                sceneId: message.sceneId,
                replyTarget: message.replyTarget,
                replyToMessageId: null,
                text: first.content,
                proactive: true,
              })
            }
          } else {
            const take = pending.slice(0, this.#opts.maxNotices ?? 3)
            for (const m of take) notices.push(m.content)
            runtime.workspace.drainPendingMessages()
          }
        }
      }

      // 4.3 调角色引擎
      const guidance = [
          ...(options.guidance ?? []),
          ...(decision?.responseBudget ? [BUDGET_GUIDANCE[decision.responseBudget]] : []),
          ...(adapter.replyFormatGuidance?.() ?? []),
      ]
        const attachmentData = message.attachmentData ?? await adapter.readAttachments?.(message) ?? []
        const sceneData = [...(options.sceneData ?? []), ...attachmentData]
      const result = await runtimeManager.send(runtime, {
        onReplyDelta,
        identityKey: thread,
        ...(runtime.social ? { speaker: socialSpeaker(key, message.identity.displayName),
            ...(isSharedScene(message.scene) && message.sceneId ? { groupSocial: {
                sceneKey: `${message.platform}:${message.scene}:${message.sceneId}`, recent: options.socialSpeakers,
            } } : {}) } : {}),
        text: message.text,
        notices: [...extraNotices, ...notices],
        ...(guidance.length ? { guidance } : {}),
        ...(options.thoughtData?.length ? { thoughtData: options.thoughtData } : {}),
        ...(options.silentOnBudgetExceeded ? { silentOnBudgetExceeded: true } : {}),
        ...(options.learnStyle === false ? { learnStyle: false } : {}),
        ...(sceneData.length ? { sceneData } : {}),
        ...(message.scene === 'group' || message.scene === 'guild' ? { sharedScene: true } : {}),
      })
      runtimeManager.saveSnapshot(runtime)
      if (options.silentOnBudgetExceeded && !result.reply) {
        // Silent over-budget turn: there is nothing to deliver.
        return { reply: '', sessionId, delivery: null, status: 'replied' as InboundStatus, usage: null }
      }

      // 4.4 发送回复
      const outbound = this.#outbound(message, result.reply, decision?.target)
      const delivery = await this.#deliver(adapter, outbound)
      if (delivery.queued) {
        runtime.workspace.queueProactive('boundary_pushback', result.reply)
      }
      return {
        reply: result.reply,
        modelReply: result.modelReply,
        sessionId,
        delivery,
        status: 'replied' as InboundStatus,
        usage: result.usage ?? null,
      }
    })

    const status: InboundStatus =
      outcome.status === 'command' ? 'command' : outcome.delivery && !outcome.delivery.ok && !outcome.delivery.queued
        ? 'delivery_failed'
        : 'replied'
    platformStore.updateProcessedStatus(message.platform, message.platformMessageId, status)

    return {
      status,
      platform: message.platform,
      platformMessageId: message.platformMessageId,
      instanceId,
      sessionId: outcome.sessionId,
      reply: outcome.reply,
      ...(outcome.modelReply ? { modelReply: true } : {}),
      delivery: outcome.delivery,
      reason: outcome.delivery?.error?.code ?? null,
      usage: outcome.usage ?? null,
    }
  }

  /** 主动推送（仅当适配器声明具备该能力）。 */
  async deliverProactive(
    platform: string,
    identity: PlatformIdentity,
    scene: OutboundMessage['scene'],
    sceneId: string | null,
    replyTarget: string,
    text: string,
  ): Promise<MessageDeliveryResult> {
    const adapter = this.#adapters.get(platform)
    const started = this.#opts.clock.nowSim()
    if (!adapter) {
      return {
        ok: false,
        platformMessageId: null,
        queued: true,
        error: { code: 'NOT_SUPPORTED', message: '没有该平台适配器', retryable: false },
        latencyMs: 0,
      }
    }
    if (!adapter.capabilities.proactive) {
      return {
        ok: false,
        platformMessageId: null,
        queued: true,
        error: { code: 'NOT_SUPPORTED', message: '平台未声明主动消息能力', retryable: false },
        latencyMs: this.#opts.clock.nowSim() - started,
      }
    }
    return adapter.send({
      platform,
      identity,
      scene,
      sceneId,
      replyTarget,
      replyToMessageId: null,
      text,
      proactive: true,
    })
  }

  #outbound(message: NormalizedMessage, text: string, replyToMessageId = message.platformMessageId): OutboundMessage {
    return {
      platform: message.platform,
      identity: message.identity,
      scene: message.scene,
      sceneId: message.sceneId,
      replyTarget: message.replyTarget,
      replyToMessageId,
      text,
      proactive: false,
      inboundAt: message.timestamp,
    }
  }

  /** 发送失败的可重试错误重试一次；限流不重试（避免加剧限流）。 */
  async #deliver(adapter: PlatformAdapter, outbound: OutboundMessage): Promise<MessageDeliveryResult> {
    const first = await adapter.send(outbound)
    if (first.ok || first.queued) return first
    const code = first.error?.code
    if (!first.error?.retryable || code === 'RATE_LIMITED') return first
    await new Promise((resolve) => setTimeout(resolve, 150))
    const second = await adapter.send(outbound)
    return { ...second, latencyMs: first.latencyMs + second.latencyMs }
  }

  #reject(platform: string, messageId: string | null, reason: string, instanceId: string | null): InboundOutcome {
    return {
      status: 'rejected',
      platform,
      platformMessageId: messageId,
      instanceId,
      sessionId: null,
      reply: null,
      delivery: null,
      reason,
      usage: null,
    }
  }
}
