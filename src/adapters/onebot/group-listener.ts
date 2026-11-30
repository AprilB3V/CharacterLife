/**
 * OneBot group listener: hear every group message, reply only when it is worth it.
 *
 * Without it a group chat only reaches the character when someone @-mentions the bot. With it:
 *
 *   every group message → in-memory transcript of that group (never written to the database)
 *   @-mention           → the normal reply path, with the transcript as data
 *   anything else       → debounced per group → thinking loop (cheap model) decides silent / speak
 *                         → speaks through the gateway on the last speaker's thread
 *
 * Guard rails, all per group: a shared willingness (speaking to A also quiets her towards B),
 * a cooldown after she spoke, an hourly cap on unprompted lines, an optional group allowlist,
 * and a thinker failure means silence. Other people's lines never land in one person's memory:
 * a silent decision records nothing, and a spoken turn only takes the last speaker's own words
 * as the user turn while the rest of the transcript goes in as data.
 */

import type { RuntimeBundle } from '../../api/runtime-factory.ts'
import type { InboundOutcome } from '../../api/gateway.ts'
import { identityKey } from '../../api/gateway.ts'
import { guidanceFor } from '../../api/think-guidance.ts'
import type { NormalizedMessage, PlatformAdapter } from '../protocol.ts'
import { createGroupInterests } from './group-interests.ts'

export interface GroupListenOptions {
    interestWeights?: Readonly<Record<string, number>>
  /** Raw group ids to listen in; empty = every group. Other groups keep the @-only behavior. */
  groups?: readonly string[]
  /** Quiet time after the last message before thinking, ms (merged per group). Default 8000-15000. */
  wait?: { minMs: number; maxMs: number }
  /** Longest a batch may be held from its first message (default 30000). */
  maxHoldMs?: number
  /** No unprompted line within this long after she last spoke in the group (default 90000). */
  cooldownMs?: number
  /** Most unprompted lines per group per hour (default 12). */
  maxPerHour?: number
  /** Willingness needed to speak unprompted, 0..1 (default 0.6; higher = quieter). */
  speakThreshold?: number
  /** Transcript lines kept per group (default 30) and their max age (default 3h). */
  contextLines?: number
  contextMaxAgeMs?: number
  /** Extra names she answers to (the character's own name is always included). */
  names?: readonly string[]
}

export interface TranscriptLine {
  id: string | null
  speaker: string
  text: string
  at: number
  self: boolean
}

export interface GroupListenerHandle {
  /** True when unprompted messages from this group are heard. */
  listensTo(groupId: string): boolean
  /** Add an admitted group message to the transcript. */
  hear(message: NormalizedMessage): void
  /** Queue an unprompted message for the debounced thinking pass. */
  consider(message: NormalizedMessage): void
  /** Drop the pending unprompted batch (a direct reply is coming). */
  cancel(groupId: string): void
  /** Record what she said in the group (transcript, cooldown). */
  recordSelf(groupId: string, text: string): void
  /** Transcript lines as data, without the given message ids (they are the turn itself). */
  sceneData(groupId: string, excludeIds?: ReadonlySet<string>): string[]
  transcript(groupId: string): readonly TranscriptLine[]
  /** Run pending batches now (shutdown). */
  flushAll(): Promise<void>
  readonly pending: number
  readonly interestPolicy: { topics: number; learning: boolean }
}

export interface GroupListenerDeps {
  runtime: RuntimeBundle
  adapter: PlatformAdapter
  options?: GroupListenOptions
  log?: (payload: Record<string, unknown>) => void
  track?: (promise: Promise<unknown>) => void
  random?: () => number
  now?: () => number
}

interface Batch {
  messages: NormalizedMessage[]
  firstAt: number
  timer: ReturnType<typeof setTimeout> | null
}

const LINE_CHARS = 200
const ALLOWED_DECISIONS = ['silent', 'reply', 'tease', 'advise'] as const

/** Trusted situation for the thinker: fixed text only, never group content. */
const GROUP_SITUATION = [
  '你在一个 QQ 群里旁听，群友之间在聊天，大多数消息不是对你说的。每条消息前面是发言人的称呼，“你”是你自己。',
  '群里公开聊到感兴趣的话题时，你是可以自然加入的群友。按你有没有具体的一句想接来选 decision，没被点名也可以 reply。有人向大家提问且你知道答案时也可以接。',
  '没有想补充的内容、遇到私人对话或对方还没说完就选 silent。开口频率和兴趣加权由运行时计算。',
  '不要每条都接，不要复述别人的话，不要为了存在感插话，别人两个人聊得正热时别打断。你刚说过话就更要克制。',
  'turn 只有在对方明确是在跟你说话时才是 asking_me。',
].join('\n')

/** Trusted guidance for an unprompted line (decision words come from the vocabulary). */
const GROUP_REPLY_GUIDANCE = [
  '这是你在群里主动接话，没有人点名找你：一两句就够，像群友随口接一句。',
  '不要解释你为什么插话，不要总结前面的聊天，不要同时回应好几个人。',
]

export function speakerLabel(message: NormalizedMessage): string {
  const name = message.identity.displayName?.trim()
  if (name) return name.slice(0, 24)
  // Pseudonymous id tail: stable per person, never the QQ number.
  return `群友${message.identity.platformUserId.slice(-4)}`
}

export function createGroupListener(deps: GroupListenerDeps): GroupListenerHandle {
  const { runtime, adapter } = deps
  const opts = deps.options ?? {}
  const log = deps.log ?? (() => {})
  const track = deps.track ?? (() => {})
  const random = deps.random ?? Math.random
  const now = deps.now ?? Date.now
  const groups = new Set((opts.groups ?? []).map(String).filter(Boolean))
  const wait = opts.wait ?? { minMs: 8000, maxMs: 15000 }
  const maxHoldMs = opts.maxHoldMs ?? 30_000
  const cooldownMs = opts.cooldownMs ?? 90_000
  const maxPerHour = opts.maxPerHour ?? 12
  const speakThreshold = opts.speakThreshold ?? 0.6
  const contextLines = opts.contextLines ?? 30
  const contextMaxAgeMs = opts.contextMaxAgeMs ?? 3 * 3600_000
  const names = [runtime.template.profile.name, ...(opts.names ?? [])].map((n) => n.trim()).filter(Boolean)
  const canThink = runtime.thinkProvider !== null
  const interests = canThink ? createGroupInterests(runtime, opts.interestWeights,
      reason => log({ level: 'warn', kind: 'listen/group/self', reason })) : null

  const transcripts = new Map<string, TranscriptLine[]>()
  const batches = new Map<string, Batch>()
  const busy = new Set<string>()
  const lastSelfAt = new Map<string, number>()
  const unprompted = new Map<string, number[]>()

  if (!canThink) {
    log({ level: 'warn', msg: '群聊旁听：没有思考模型，只记录群聊上下文，不会主动接话（配置 CHARACTERLIFE_THINK_* 或 ONEBOT_GROUP_THINK_WITH_CHAT=true）' })
  }

  const prune = (groupId: string): TranscriptLine[] => {
    const lines = (transcripts.get(groupId) ?? []).filter((line) => now() - line.at <= contextMaxAgeMs).slice(-contextLines)
    transcripts.set(groupId, lines)
    return lines
  }

  const push = (groupId: string, line: TranscriptLine): void => {
    const lines = prune(groupId)
    lines.push(line)
    if (lines.length > contextLines) lines.splice(0, lines.length - contextLines)
  }

  const render = (lines: readonly TranscriptLine[], exclude?: ReadonlySet<string>): string[] =>
    lines.filter((line) => !(line.id && exclude?.has(line.id))).map((line) => `${line.speaker}：${line.text}`)

  const recentUnprompted = (groupId: string): number[] => {
    const list = (unprompted.get(groupId) ?? []).filter((at) => now() - at < 3600_000)
    unprompted.set(groupId, list)
    return list
  }

  function schedule(groupId: string, batch: Batch): void {
    if (batch.timer) clearTimeout(batch.timer)
    const delay = wait.minMs + random() * Math.max(0, wait.maxMs - wait.minMs)
    const capped = Math.max(0, Math.min(delay, batch.firstAt + maxHoldMs - now()))
    batch.timer = setTimeout(() => track(flush(groupId)), capped)
  }

  const settle = (messages: readonly NormalizedMessage[], status: string): void => {
    for (const m of messages) runtime.platformStore.updateProcessedStatus(m.platform, m.platformMessageId, status)
  }

  async function flush(groupId: string): Promise<void> {
    const batch = batches.get(groupId)
    if (!batch) return
    if (busy.has(groupId)) {
      // A pass for this group is still running: try again after it.
      schedule(groupId, batch)
      return
    }
    batches.delete(groupId)
    if (batch.timer) clearTimeout(batch.timer)
    busy.add(groupId)
    try {
      await think(groupId, batch)
    } catch (err) {
      log({ level: 'error', msg: '群聊旁听处理失败', error: (err as Error).message })
    } finally {
      busy.delete(groupId)
    }
  }

  async function think(groupId: string, batch: Batch): Promise<void> {
    const started = now()
    const messages = batch.messages
    let matchedWeight: number | undefined
    const skip = (reason: string): void => {
      settle(messages, 'ignored')
      log({ level: 'info', kind: 'listen/group', status: 'silent', reason, heard: messages.length, matchedWeight, ms: now() - started })
    }
    if (!canThink) return skip('NO_THINKER')
    const spokeAt = lastSelfAt.get(groupId) ?? 0
    if (now() - spokeAt < cooldownMs) return skip('COOLDOWN')
    if (recentUnprompted(groupId).length >= maxPerHour) return skip('HOURLY_CAP')

    const last = messages[messages.length - 1]!
    const ids = new Set(messages.map((m) => m.platformMessageId))
    const recent = render(prune(groupId), ids)
    const inputs = messages.map((m) => ({ kind: 'speech' as const, text: `${speakerLabel(m)}：${m.text}`.slice(0, 500), ref: m.platformMessageId }))

    const { identityService, runtimeManager } = runtime
    const instanceId = identityService.resolveOrCreate(last.platform, last.identity.platformUserId, last.identity.displayName).instance.id
    const rt = runtimeManager.get(instanceId)
    const catalog = interests?.current() ?? []
    const outcome = await runtimeManager.withLock(instanceId, () => runtimeManager.think(rt, {
      identityKey: `${identityKey(last.identity)}#group:${groupId}`,
      inputs,
      recent,
      interests: catalog,
      policy: { allowed: ALLOWED_DECISIONS, speakThreshold, situation: GROUP_SITUATION, names },
      willingnessKey: `onebot-group:${groupId}`,
      quietOnFallback: true,
      recordSilence: false,
    }))
    matchedWeight = catalog.find(t => t.label === outcome.thought.matchedInterest)?.weight ?? 0
    if (outcome.silent) return skip(`THOUGHT: ${outcome.thought.ruling}`.slice(0, 120))
    // She spoke in this group while thinking (a direct reply): do not pile a second line on it.
    if ((lastSelfAt.get(groupId) ?? 0) > spokeAt) return skip('SPOKE_MEANWHILE')

    // Only the last speaker's own words become their user turn; everyone else's stay data.
    const own = messages.filter((m) => identityKey(m.identity) === identityKey(last.identity))
    const others = messages.filter((m) => identityKey(m.identity) !== identityKey(last.identity)).map((m) => m.platformMessageId)
    const message: NormalizedMessage = { ...last, text: own.map((m) => m.text).join('\n') }
    const brief = rt.extension?.thoughtGuidance?.(outcome.thought) ?? guidanceFor(outcome.thought)
    const sceneData = render(prune(groupId), new Set(own.map((m) => m.platformMessageId)))
    const settlement = outcome.thought.turn !== 'asking_me' && !outcome.thought.fallback
        ? interests?.plan(outcome.thought.matchedInterest, last) : null
    const result: InboundOutcome = await runtime.gateway.handleMessage(adapter, message, [], undefined, {
      guidance: [...brief.guidance, ...GROUP_REPLY_GUIDANCE],
      thoughtData: brief.data,
      preAdmitted: true,
      silentOnBudgetExceeded: true,
      sceneData,
    })
    settle(own.slice(0, -1), result.status)
    settle(messages.filter((m) => others.includes(m.platformMessageId)), 'ignored')
    if (result.reply && result.delivery?.ok) {
      recordSelf(groupId, result.reply)
      recentUnprompted(groupId).push(now())
      if (result.modelReply) settlement?.(result.delivery)
    }
    log({ level: 'info', kind: 'listen/group', status: result.reply ? result.status : 'silent', instance: result.instanceId,
      decision: outcome.thought.decision, matchedWeight, heard: messages.length, reason: result.reason, ms: now() - started })
  }

  function recordSelf(groupId: string, text: string): void {
    const clean = text.replace(/\s+/g, ' ').trim()
    if (!clean) return
    push(groupId, { id: null, speaker: '你', text: clean.slice(0, LINE_CHARS), at: now(), self: true })
    lastSelfAt.set(groupId, now())
  }

  const handle: GroupListenerHandle = {
    listensTo(groupId) {
      return groups.size === 0 || groups.has(groupId)
    },
    hear(message) {
      if (message.scene !== 'group' || !message.sceneId) return
      const text = message.text.trim()
      if (!text) return
      push(message.sceneId, { id: message.platformMessageId, speaker: speakerLabel(message), text: text.slice(0, LINE_CHARS), at: now(), self: false })
    },
    consider(message) {
      const groupId = message.sceneId
      if (message.scene !== 'group' || !groupId) return
      let batch = batches.get(groupId)
      if (!batch) {
        batch = { messages: [], firstAt: now(), timer: null }
        batches.set(groupId, batch)
      }
      batch.messages.push(message)
      schedule(groupId, batch)
    },
    cancel(groupId) {
      const batch = batches.get(groupId)
      if (!batch) return
      if (batch.timer) clearTimeout(batch.timer)
      batches.delete(groupId)
      // They are in the transcript, which the direct reply sees.
      settle(batch.messages, 'ignored')
    },
    recordSelf,
    sceneData(groupId, excludeIds) {
      return render(prune(groupId), excludeIds)
    },
    transcript(groupId) {
      return prune(groupId)
    },
    async flushAll() {
      await Promise.allSettled([...batches.keys()].map((groupId) => flush(groupId)))
    },
    get pending() {
      return batches.size
    },
    get interestPolicy() {
        return { topics: interests?.size ?? 0, learning: interests?.learning ?? false }
    },
  }
  return handle
}
