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
import { socialSpeaker } from '../../runtime/instance-runtime.ts'
import type { SpeakerInfo } from '../../runtime/social/extractor.ts'
import { DEFAULT_SOCIAL_CONFIG } from '../../kernel/social/hypotheses.ts'
import type { NormalizedMessage, PlatformAdapter } from '../protocol.ts'
import { createGroupInterests } from './group-interests.ts'
import type { OneBotMessage } from './events.ts'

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
    imageDescription?: string
    about?: string
    atSim?: number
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
    hear(message: OneBotMessage): void
  /** Queue an unprompted message for the debounced thinking pass. */
    consider(message: OneBotMessage): void
    waitForImages(groupId: string): Promise<void>
  /** Drop the pending unprompted batch (a direct reply is coming). */
  cancel(groupId: string): void
  /** Record what she said in the group (transcript, cooldown). */
  recordSelf(groupId: string, text: string): void
  /** Transcript lines as data, without the given message ids (they are the turn itself). */
  sceneData(groupId: string, excludeIds?: ReadonlySet<string>): string[]
    socialSpeakers(groupId: string): SpeakerInfo[]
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
    messages: OneBotMessage[]
  firstAt: number
  timer: ReturnType<typeof setTimeout> | null
}

const LINE_CHARS = 200
const ALLOWED_DECISIONS = ['silent', 'reply', 'tease', 'advise'] as const

/** Trusted situation for the thinker: fixed text only, never group content. */
const GROUP_SITUATION = [
  '你在一个 QQ 群里旁听，群友之间在聊天，大多数消息不是对你说的。每条消息前面是发言人的称呼，“你”是你自己。',
  '你也是群友。群里向大家征求建议、分享见闻或接着你刚说的话聊，而你有一句具体的回答、经验或玩笑可以贡献时，turn 填 open_floor，decision 选相应的接话动作。没有 @ 也可以接。开口频率由运行时控制。',
  '例如“大家有什么雨天活动推荐”而你有点子，用 open_floor。只是在心里感叹、别人正单独交谈、话还没说完或你没有内容可加时，用普通 turn 和 silent。',
  '只有明确来问你本人时才用 asking_me。innerOS 留作内心独白，群消息另行生成。',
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
    const pendingImages = new WeakMap<TranscriptLine, Promise<void>>()
    const socialEnabled = runtime.describe().social
    const sampled = new WeakSet<TranscriptLine>()
    const extracting = new Map<string, { addressed: boolean }>()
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
    lines.filter((line) => !(line.id && exclude?.has(line.id))).map(line =>
        [`${line.speaker}：${line.text}`, line.imageDescription].filter(Boolean).join(' '))

    function speakersOf(lines: TranscriptLine[]): SpeakerInfo[] {
        const people = new Map<string, SpeakerInfo>()
        for (const line of lines) {
            if (line.about) people.set(line.about, { about: line.about, label: line.speaker })
        }
        return [...people.values()]
    }

    function socialLines(groupId: string): TranscriptLine[] {
        const cutoff = runtime.clock.nowSim() - DEFAULT_SOCIAL_CONFIG.sessionGapMs
        return prune(groupId).filter(line => line.atSim !== undefined && line.atSim >= cutoff)
    }

    function sampleGroup(groupId: string, addressed: boolean): void {
        const active = extracting.get(groupId)
        if (active) {
            active.addressed ||= addressed
            return
        }
        const host = runtime.runtimeManager.groupSocialRuntime(`onebot:group:${groupId}`)
        if (!host?.social) return
        const nowSim = runtime.clock.nowSim()
        const fresh = socialLines(groupId).filter(line => !sampled.has(line))
        const human = fresh.filter(line => line.about)
        if (!human.length || (!addressed && human.length < Math.min(host.social.groupEvery, contextLines))) return
        for (const line of fresh) sampled.add(line)
        const next = { addressed: false }
        extracting.set(groupId, next)
        const update = runtime.runtimeManager.observeSocial(host, {
            sceneId: host.instanceId, sessionId: host.instanceId, scene: 'group', turnId: `onebot:${human.at(-1)!.id}`,
            speakers: speakersOf(human), lines: fresh.map(line => ({ from: line.about ?? 'self', text: line.text, atSim: line.atSim })),
            addressed, sampled: true, nowSim,
        })
        track(update.finally(() => {
            extracting.delete(groupId)
            sampleGroup(groupId, next.addressed)
        }))
    }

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

    await Promise.all([...messages.map(m => m.imagesReady), handle.waitForImages(groupId)])
    const last = messages[messages.length - 1]!
    const ids = new Set(messages.map((m) => m.platformMessageId))
    const recent = render(prune(groupId), ids)
    const inputs = messages.map(m => ({ kind: 'speech' as const,
        text: [`${speakerLabel(m)}：${m.text}`, ...(m.attachmentData ?? [])].join(' ').slice(0, 500), ref: m.platformMessageId }))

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
      additionalTurns: ['open_floor'],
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
    const message: NormalizedMessage = { ...last, text: own.map(m => m.text).join('\n'),
        attachmentData: own.flatMap(m => m.attachmentData ?? []) }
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
      ...(socialEnabled ? { socialSpeakers: handle.socialSpeakers(groupId) } : {}),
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
    push(groupId, { id: null, speaker: '你', text: clean.slice(0, LINE_CHARS), at: now(), self: true,
        ...(socialEnabled ? { atSim: runtime.clock.nowSim() } : {}) })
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
      const line: TranscriptLine = { id: message.platformMessageId, speaker: speakerLabel(message), text: text.slice(0, LINE_CHARS), at: now(), self: false,
          ...(socialEnabled ? { about: socialSpeaker(identityKey(message.identity)).about, atSim: runtime.clock.nowSim() } : {}) }
      push(message.sceneId, line)
      if (message.imagesReady) {
          pendingImages.set(line, message.imagesReady.then(() => {
              line.imageDescription = message.attachmentData?.join(' ').slice(0, 500)
              pendingImages.delete(line)
          }))
      }
      if (socialEnabled) sampleGroup(message.sceneId, message.raw.mentioned === true)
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
    async waitForImages(groupId) {
        await Promise.all(prune(groupId).map(line => pendingImages.get(line)))
    },
    sceneData(groupId, excludeIds) {
      return render(prune(groupId), excludeIds)
    },
    socialSpeakers(groupId) {
        return socialEnabled ? speakersOf(socialLines(groupId)) : []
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
