import type { Integrity } from '../integrity/index.ts'
import { contentHash } from '../integrity/canonical.ts'
import type { Actor, PolicyEngine } from '../policy/policy.ts'
import { RUNTIME_ACTOR } from '../policy/policy.ts'
import type { CharacterProfile } from '../types.ts'
import { DAY } from '../util/clock.ts'
import { entryAt, resolveSelfCheck, SELF_ALGORITHM } from './self-check.ts'
import type { SelfEntry, SelfEvidence, SelfLayer, SelfOpportunity, SelfProposal, SelfTopic, SelfTrack } from './self-check.ts'

export * from './self-check.ts'

interface Topic extends SelfTopic { affinity: number }
interface Configuration { algorithm: string; instanceId: string; worldSeed: string; topics: Topic[] }
interface Evidence extends SelfEvidence { seq: number; intentSeq: number; authoritySeq: number; day: number }
export interface SelfView extends SelfEntry { layer: SelfLayer; key: string; label: string }

type Check = Extract<ReturnType<typeof resolveSelfCheck>, { code: 'CHECKED' }>
interface Reflection {
    algorithm: string
    atSim: number
    offerId: string
    trigger: SelfOpportunity['trigger']
    key: string
    evidenceRefs: string[]
    proposal: unknown
    code: string
    check?: Check
}
const LAYERS: readonly SelfLayer[] = ['interest', 'selfBelief']
const MAX_BATCH = 4
const simDay = (now: number) => Math.floor(now / DAY)
const offerId = (offer: SelfOpportunity, day: number) =>
    contentHash([day, offer.trigger, offer.key, offer.evidence.map(f => f.eventId).sort()])

/** A projection of the character's private Ledger. The single reflection append is the commit. */
export class SelfEvolution {
    #integrity: Integrity
    #policy: PolicyEngine
    #now: () => number
    #actorId: string
    #cursor = 0
    #config?: Configuration
    #disabled = false
    #topics = new Map<string, Topic>()
    #facts = new Map<string, Evidence[]>()
    #seenEvents = new Set<string>()
    #usedSets = new Set<string>()
    #lastOffer = new Map<string, string>()
    #tracks = new Map<string, SelfTrack>()
    #spent = new Map<SelfLayer, number>()
    #spentDay = -1
    #latestSim = 0
    #authorities = new Map<string, number>()

    constructor(integrity: Integrity, policy: PolicyEngine, actorId: string, now: () => number) {
        this.#integrity = integrity
        this.#disabled = !integrity.ledger.validOnRestore
        this.#policy = policy
        this.#actorId = actorId
        this.#now = now
    }

    /** Install the host's evidence vocabulary before using it; restored ledgers retain their configuration. */
    configure(instanceId: string, topics: readonly SelfTopic[], profile: Readonly<CharacterProfile>, appendTopics = false): void {
        this.#sync()
        const seed = this.#integrity.seedStreams().find(stream => stream.name === 'world')?.seed
        if (!seed || !instanceId) throw new Error('Self evolution requires an instance and a registered world seed')
        if (!topics.length || new Set(topics.map(t => t.key)).size !== topics.length ||
            topics.some(t => [t.key, t.interest, t.selfBelief].some(s => !s.trim() || s.length > 100 || /[\r\n]/.test(s)))) {
            throw new Error('Invalid Self topic catalog')
        }
        const likes = new Set([...profile.interests, ...profile.traits, ...profile.values])
        const config: Configuration = {
            algorithm: SELF_ALGORITHM, worldSeed: seed, instanceId,
            topics: topics.map(({ key, interest, selfBelief, seedAnchors = [] }) => ({
                key, interest, selfBelief, affinity: Number(seedAnchors.some(s => likes.has(s))) -
                    Number(seedAnchors.some(s => profile.dislikes.includes(s))),
            })),
        }
        if (this.#disabled) throw new Error('Self evolution Ledger unavailable')
        if (this.#config && appendTopics) {
            if (instanceId !== this.#config.instanceId || seed !== this.#config.worldSeed) throw new Error('Self instance changed')
            for (const topic of config.topics) {
                const existing = this.#topics.get(topic.key)
                if (existing && (topic.interest !== existing.interest || topic.selfBelief !== existing.selfBelief)) {
                    throw new Error('Self topic changed meaning')
                }
            }
            const additions = config.topics.filter(t => !this.#topics.has(t.key))
            if (!additions.length) return
            config.topics = [...this.#topics.values(), ...additions]
        } else if (this.#config && contentHash(config) !== contentHash(this.#config)) {
            throw new Error('Self evolution configuration conflicts with the Ledger')
        } else if (this.#config) return
        this.#integrity.record('self.config', 'runtime', config)
    }

    #sync(through = this.#integrity.ledger.size): void {
        const ledger = this.#integrity.ledger
        while (!this.#disabled && this.#cursor < through) {
            const rec = ledger.get(++this.#cursor)!
            if (rec.kind === 'authority_registered') {
                const reg = ledger.content(rec.seq) as { id: string; scopes: string[] } | undefined
                if (reg?.scopes.includes('world.action')) this.#authorities.set(reg.id, rec.seq)
            } else if (rec.kind === 'self.config' || rec.kind === 'self.reflection') {
                const data = ledger.content(rec.seq) as Configuration | Reflection | undefined
                // Without the consumed batch or the original rules a safe continuation is impossible.
                if (!data || data.algorithm !== SELF_ALGORITHM) this.#disabled = true
                else if (rec.kind === 'self.config') {
                    this.#config = data as Configuration
                    this.#topics = new Map(this.#config.topics.map(t => [t.key, t]))
                } else this.#apply(data as Reflection)
            } else if (this.#config && rec.kind === 'fact') {
                this.#indexFact(rec.seq, rec.actor, rec.atSim)
            } else if (rec.kind === 'tombstone') {
                const target = (ledger.content(rec.seq) as { target?: number } | undefined)?.target
                const kind = target && ledger.get(target)?.kind
                if (kind === 'self.config' || kind === 'self.reflection') this.#disabled = true
            }
        }
    }

    #indexFact(seq: number, authority: string, atSim: number): void {
        const ledger = this.#integrity.ledger
        const authoritySeq = this.#authorities.get(authority)
        if (!authoritySeq || ledger.isErased(authoritySeq)) return
        const fact = ledger.content(seq) as { authority: string; scope: string; intent: number; content?: {
            actionId: string; eventId: string; verb: string; target: string | null; result: string
        } } | undefined
        if (fact?.scope !== 'world.action' || fact.authority !== authority || !Number.isInteger(fact.intent)) return
        const result = fact.content
        if (!result || typeof result.eventId !== 'string' || !result.eventId ||
            (result.result !== 'succeeded' && result.result !== 'failed')) return
        const record = ledger.get(fact.intent)
        if (record?.kind !== 'intent' || record.actor !== this.#actorId || record.seq >= seq) return
        const intent = ledger.content(record.seq) as { ref: string; content?: {
            source?: string; instanceId?: string; verb: string; target: string | null
        } } | undefined
        if (intent?.content?.source !== 'autonomy' || intent.content.instanceId !== this.#config?.instanceId || result.actionId !== intent.ref ||
            result.verb !== intent.content.verb || result.target !== intent.content.target) return
        const key = `${result.verb}(${result.target ?? '*'})`
        if (!this.#topics.has(key) || this.#seenEvents.has(result.eventId)) return
        this.#seenEvents.add(result.eventId)
        this.#latestSim = Math.max(this.#latestSim, atSim)
        const facts = this.#facts.get(key) ?? []
        facts.push({ seq, intentSeq: record.seq, authoritySeq, day: simDay(atSim), eventId: result.eventId, result: result.result })
        this.#facts.set(key, facts)
    }

    #apply(record: Reflection): void {
        this.#lastOffer.set(record.key, record.offerId)
        this.#latestSim = Math.max(this.#latestSim, record.atSim)
        if (!record.check) return
        const check = record.check
        const p = record.proposal as SelfProposal
        this.#usedSets.add(check.evidenceSetId)
        // Close this topic's evidence window; the next roll requires a new event.
        this.#facts.delete(record.key)
        this.#tracks.set(`${p.layer}:${p.key}`, check.next)
        const day = simDay(record.atSim)
        if (day !== this.#spentDay) {
            this.#spent.clear()
            this.#spentDay = day
        }
        this.#spent.set(p.layer, (this.#spent.get(p.layer) ?? 0) + Math.abs(check.delta))
    }

    entries(): SelfView[] {
        this.#sync()
        const entries: SelfView[] = []
        if (this.#disabled) return entries
        for (const topic of this.#topics.values()) {
            for (const layer of LAYERS) {
                const entry = entryAt(this.#tracks.get(`${layer}:${topic.key}`)?.entry ?? null, Math.max(this.#now(), this.#latestSim))
                if (entry) entries.push({ layer, key: topic.key, label: topic[layer], ...entry })
            }
        }
        return entries.sort((a, b) => b.level - a.level)
    }

    opportunity(): SelfOpportunity | null {
        this.#sync()
        return this.#offerAt(this.#now())
    }

    #offerAt(now: number): SelfOpportunity | null {
        if (this.#disabled || now < this.#latestSim) return null
        const ledger = this.#integrity.ledger
        const day = simDay(now)
        for (const [key, batch] of this.#facts) {
            const facts: Evidence[] = []
            for (let i = batch.length - 1; i >= 0 && facts.length < MAX_BATCH; i--) {
                const f = batch[i]!
                if (!ledger.isErased(f.seq) && !ledger.isErased(f.intentSeq) && !ledger.isErased(f.authoritySeq)) facts.unshift(f)
            }
            if (!facts.length) continue
            const periodic = facts.some(f => f.day < day)
            if (!periodic && facts.length < 2) continue
            const topic = this.#topics.get(key)!
            const offer: SelfOpportunity = {
                key, interest: topic.interest, selfBelief: topic.selfBelief, trigger: periodic ? 'periodic' : 'repetition',
                evidence: facts.map(({ eventId, result }) => ({ eventId, result })),
            }
            if (offerId(offer, day) !== this.#lastOffer.get(key)) return offer
        }
        return null
    }

    /** Recheck after the awaited Mind step, then append proposal and ruling together. */
    reflect(actor: Actor, offered: SelfOpportunity, raw: unknown): string {
        this.#sync()
        const now = this.#now()
        const current = this.#offerAt(now)
        const day = simDay(now)
        const id = offerId(offered, day)
        const refs = offered.evidence.map(f => f.eventId).sort()
        const policy = this.#policy.evaluateSelfReflection(actor, raw, offered.key, refs)
        if (policy === 'CAPABILITY_MISSING' || !current || offerId(current, day) !== id ||
            this.#usedSets.has(contentHash(refs))) {
            const code = policy === 'CAPABILITY_MISSING' ? policy : 'STALE_EVIDENCE'
            this.#integrity.record('self.rejected', actor.id, { algorithm: SELF_ALGORITHM, offerId: id, code })
            return code
        }
        const record = this.#ruling(current, raw, policy, now)
        this.#integrity.record('self.reflection', actor.id, record)
        return record.code
    }

    #ruling(current: SelfOpportunity, raw: unknown, policy: string, now: number): Reflection {
        const day = simDay(now)
        const refs = current.evidence.map(f => f.eventId).sort()
        const record: Reflection = {
            algorithm: SELF_ALGORITHM, atSim: now, offerId: offerId(current, day), key: current.key, trigger: current.trigger,
            evidenceRefs: refs, proposal: raw, code: policy,
        }
        if (policy === 'ALLOWED') {
            const { layer, key, direction, reason } = raw as SelfProposal
            const proposal = { layer, key, direction, reason, evidenceRefs: refs }
            record.proposal = proposal
            const resolved = resolveSelfCheck({
                proposal, evidence: current.evidence, now, worldSeed: this.#config!.worldSeed,
                instanceId: this.#config!.instanceId, affinity: this.#topics.get(key)!.affinity,
                track: this.#tracks.get(`${layer}:${key}`), spent: day === this.#spentDay ? this.#spent.get(layer) ?? 0 : 0,
            })
            record.code = resolved.code
            if (resolved.code === 'CHECKED') record.check = resolved
        }
        return record
    }

    /** Recompute each ruling from preceding facts and recorded proposals, without calling a Mind. */
    verifyReplay(): { ok: boolean; checks: number; brokenAt?: number } {
        const ledger = this.#integrity.ledger
        const chain = ledger.verify()
        if (!chain.ok) return { ok: false, checks: 0, brokenAt: chain.brokenAt }
        const replay = new SelfEvolution(this.#integrity, this.#policy, this.#actorId, this.#now)
        let checks = 0
        for (const rec of ledger.records({ kind: 'self.reflection' })) {
            replay.#sync(rec.seq - 1)
            const stored = ledger.content(rec.seq) as Reflection | undefined
            const current = stored && replay.#offerAt(stored.atSim)
            if (!current || !stored) return { ok: false, checks, brokenAt: rec.seq }
            const refs = current.evidence.map(f => f.eventId).sort()
            const policy = this.#policy.evaluateSelfReflection(RUNTIME_ACTOR, stored.proposal, current.key, refs)
            const ruling = replay.#ruling(current, stored.proposal, policy, stored.atSim)
            if (contentHash(ruling) !== contentHash(stored)) return { ok: false, checks, brokenAt: rec.seq }
            if (ruling.check) checks++
        }
        return { ok: true, checks }
    }
}

export function renderSelfEntries(entries: readonly SelfView[]): string {
    if (!entries.length) return ''
    return ['【近期形成的自我认识｜经验资料】', ...entries.slice(0, 8).map(e =>
        `- ${e.layer === 'interest' ? '兴趣' : '自我认知'}：${e.label}（${e.status === 'tentative' ? '试探中' : '多次印证'}，${e.level}%）`)].join('\n')
}
