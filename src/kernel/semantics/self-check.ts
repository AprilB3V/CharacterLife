import { contentHash } from '../integrity/canonical.ts'
import { StreamRng } from '../integrity/seeds.ts'
import { DAY, HOUR } from '../util/clock.ts'

export const SELF_ALGORITHM = 'self-d20/0.1'
export type SelfLayer = 'interest' | 'selfBelief'
export type SelfDirection = 1 | -1

/** A topic binds two stable Self attributes to one real world action. Labels come from the host. */
export interface SelfTopic {
    key: string
    interest: string
    selfBelief: string
    seedAnchors?: readonly string[]
}

export interface SelfProposal {
    layer: SelfLayer
    key: string
    direction: SelfDirection
    evidenceRefs: string[]
    reason: string
}

export interface SelfEvidence {
    eventId: string
    result: 'succeeded' | 'failed'
}

export interface SelfOpportunity {
    trigger: 'repetition' | 'periodic'
    key: string
    interest: string
    selfBelief: string
    evidence: SelfEvidence[]
}

export interface SelfEntry {
    level: number
    status: 'tentative' | 'established'
    confirmations: number
    changedAt: number
    direction: SelfDirection
}

export interface SelfTrack {
    entry: SelfEntry | null
    pressure: number
    pressureAt: number
    lastChange: { at: number; direction: SelfDirection } | null
}

const RULES = {
    interest: { dc: 9, step: 10, maxStep: 15, dailyCap: 30 },
    selfBelief: { dc: 13, step: 6, maxStep: 9, dailyCap: 18 },
}

/** Tentative levels lose one third of their stored strength each full day without reinforcement. */
export function entryAt(entry: SelfEntry | null, now: number): SelfEntry | null {
    if (!entry) return null
    const { status, confirmations, changedAt, direction } = entry
    const days = status === 'established' ? 0 : Math.max(0, Math.floor((now - changedAt) / DAY))
    const level = Math.floor(entry.level * (3 - days) / 3)
    return level > 0 ? { level, status, confirmations, changedAt, direction } : null
}

interface CheckInput {
    worldSeed: string
    instanceId: string
    proposal: SelfProposal
    evidence: readonly SelfEvidence[]
    affinity: number
    now: number
    track?: SelfTrack
    spent: number
}

export function resolveSelfCheck(input: CheckInput) {
    const { now, proposal, evidence, track } = input
    const { layer, key, direction } = proposal
    const rules = RULES[layer]
    const before = entryAt(track?.entry ?? null, now)
    const level = before?.level ?? 0
    const successes = evidence.filter(fact => fact.result === 'succeeded').length
    const supporting = direction === 1 ? successes : evidence.length - successes
    if (supporting <= evidence.length / 2) return { code: 'UNSUPPORTED_DIRECTION' } as const
    const room = Math.min(direction === 1 ? 100 - level : level, rules.dailyCap - input.spent)
    if (room <= 0) return { code: 'LIMIT_REACHED' } as const
    const lastChange = track?.lastChange
    if (lastChange && now - lastChange.at < HOUR) return { code: 'COOLDOWN' } as const

    const evidenceRefs = evidence.map(fact => fact.eventId).sort()
    const evidenceSetId = contentHash(evidenceRefs)
    const seed = contentHash([input.worldSeed, input.instanceId, evidenceSetId, [layer, key, direction], SELF_ALGORITHM])
    const rng = new StreamRng(seed)
    const evidenceScore = Math.min(4, supporting)
    const mode = supporting >= 3 ? 'advantage' : supporting === 1 ? 'disadvantage' : 'normal'
    const rolls = [1 + rng.int(20)]
    if (mode !== 'normal') rolls.push(1 + rng.int(20))
    const roll = mode === 'advantage' ? Math.max(...rolls) : Math.min(...rolls)
    const age = Math.max(0, now - (track?.pressureAt ?? now))
    const oldPressure = track?.pressure ?? 0
    const pressureIn = Math.sign(oldPressure) * Math.max(0, Math.abs(oldPressure) - Math.floor(age / (6 * HOUR)))
    const pressureBonus = Math.max(0, direction * pressureIn)
    const seedAffinity = direction * input.affinity
    const dc = rules.dc + (lastChange && lastChange.direction !== direction && now - lastChange.at < DAY ? 3 : 0)
    const total = roll + evidenceScore + pressureBonus + seedAffinity
    const tier = total < dc ? 'failure' : roll === 20 || total >= dc + 5 ? 'great' : 'success'
    const amount = tier === 'failure' ? 0 : Math.min(room, rules.maxStep, rules.step * (tier === 'great' ? 1.5 : 1))
    const delta = amount === 0 ? 0 : amount * direction
    const pressureOut = tier === 'failure' ? Math.max(-4, Math.min(4, pressureIn + direction)) : 0
    let after = before
    if (amount > 0) {
        const confirmations = (before?.confirmations ?? 0) + (direction === 1 ? 1 : 0)
        after = level + delta <= 0 ? null : {
            level: level + delta,
            status: confirmations >= 3 ? 'established' : 'tentative',
            confirmations, changedAt: now, direction,
        }
    }
    // Preserve the original decay anchor on failure.
    const next: SelfTrack = {
        entry: amount > 0 ? after : entryAt(track?.entry ?? null, track?.entry?.changedAt ?? now),
        pressure: pressureOut, pressureAt: now, lastChange: amount > 0 ? { at: now, direction } : lastChange ?? null,
    }
    return {
        code: 'CHECKED', algorithm: SELF_ALGORITHM, evidenceSetId, seed, dice: 'd20',
        mode, rolls, roll, dc, total, tier, evidenceScore, seedAffinity, pressureIn, pressureBonus, pressureOut,
        cycleSpent: input.spent, delta, before, after, next,
    } as const
}
