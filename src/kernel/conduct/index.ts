import { createHash } from 'node:crypto'
import { isLowIncrement, normalizeUtterance } from '../util/utterance.ts'

export interface Addressing {
    mentionedSelf: boolean
    quotedSelf: boolean
    mentionAll: boolean
    namedSelf: boolean
}

export interface ConductInput {
    scene: 'c2c' | 'group'
    text: string
    messageId: string
    replyToMessageId?: string | null
    /** Original message IDs and verified quote IDs when the report server merged a turn. */
    evidenceRefs?: readonly string[]
    addressing?: Addressing
    command: boolean
}

export const CONDUCT_RULE = Object.freeze({
    groupWindowMs: 30_000,
    maxGroupReplies: 6,
    repeatWindowMs: 60_000,
    maxRepeatedAddresses: 2,
    maxGroups: 256,
    maxSendersPerGroup: 64,
})

export type ResponseBudget = 'brief' | 'normal' | 'extended'
export const BUDGET_GUIDANCE: Readonly<Record<ResponseBudget, string>> = {
    brief: '这轮适合简短回应，一句话就够。',
    normal: '按这轮问题自然作答，说清楚即可。',
    extended: '对方需要展开说明，可以分步回答，把必要的细节讲清楚。',
}

export interface ConductDecision {
    action: 'reply' | 'ignore'
    target?: string
    responseBudget?: ResponseBudget
    reasonCodes: string[]
    evidenceRefs?: string[]
}

function responseBudget(text: string): ResponseBudget {
    const declineDetail = /(?:不要|不用|不必|无需|别)(?:再|那么)?(?:详细|展开|分步|一步一步)/u
    const declineBrief = /(?:不要|不用|不必|别)(?:只)?(?:用)?一句话/u
    const brief = /一句话(?:概括|总结|回答|说明|说清)|(?:只用|请用)一句话|长话短说|简短(?:点|些|回答)|\b(?:in one sentence|keep it brief)\b/iu
    if (declineDetail.test(text) || (brief.test(text) && !declineBrief.test(text))) return 'brief'
    if (/一步一步|分步|详细(?:讲|说|解释)|\bstep[ -]by[ -]step\b|\bin detail\b/iu.test(text)) return 'extended'
    if (text.split('\n').every(line => isLowIncrement(line)) || /(?:晚安|再见|回头聊|等下聊|先走了|bye|good night)$/iu.test(normalizeUtterance(text))) return 'brief'
    return 'normal'
}

export function personallyAddressed(addressing?: Addressing): boolean {
    return !!(addressing?.mentionedSelf || addressing?.namedSelf || addressing?.quotedSelf)
}

interface GroupCounts {
    consecutive: number
    repliesInWindow: number
}

/** Pure ruling over one admitted turn. Commands keep their existing permission checks. */
export function decideConduct(input: ConductInput, state: GroupCounts = { consecutive: 0, repliesInWindow: 0 }): ConductDecision {
    const group = input.scene === 'group'
    const target = group ? { target: input.messageId } : {}
    const quote = group && input.addressing?.quotedSelf && input.replyToMessageId
    const evidenceRefs = input.evidenceRefs
        ? [...new Set([...input.evidenceRefs, input.messageId])]
        : quote && quote !== input.messageId ? [input.messageId, quote] : [input.messageId]
    if (input.command) return { action: 'reply', ...target, evidenceRefs, reasonCodes: ['COMMAND'] }
    if (group) {
        if (!personallyAddressed(input.addressing)) {
            return { action: 'ignore', evidenceRefs, reasonCodes: [input.addressing?.mentionAll ? 'MENTION_ALL' : 'NOT_ADDRESSED'] }
        }
        if (state.consecutive > CONDUCT_RULE.maxRepeatedAddresses) return { action: 'ignore', evidenceRefs, reasonCodes: ['REPEATED_ADDRESS'] }
        if (state.repliesInWindow >= CONDUCT_RULE.maxGroupReplies) return { action: 'ignore', evidenceRefs, reasonCodes: ['GROUP_REPLY_WINDOW'] }
    }
    const reasonCodes = group ? [
        ...(input.addressing?.mentionedSelf ? ['MENTIONED_SELF'] : []),
        ...(input.addressing?.namedSelf ? ['NAMED_SELF'] : []),
        ...(input.addressing?.quotedSelf ? ['QUOTED_SELF'] : []),
    ] : ['PRIVATE_MESSAGE']
    return { action: 'reply', ...target, responseBudget: responseBudget(input.text), reasonCodes, evidenceRefs }
}

interface SenderRun {
    fingerprint: string
    consecutive: number
    at: number
}

interface GroupWindow {
    senders: Map<string, SenderRun>
    replyTimes: number[]
}

function remember<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
    map.delete(key)
    map.set(key, value)
    if (map.size > limit) map.delete(map.keys().next().value!)
}

/** Gateway-owned state. Reserve the reply synchronously before different instances start work. */
export class ConductGroups {
    #groups = new Map<string, GroupWindow>()

    decide(input: ConductInput, groupId: string | null, senderId: string, now: number): ConductDecision {
        if (input.scene !== 'group' || !groupId || input.command || !personallyAddressed(input.addressing)) {
            return decideConduct(input)
        }
        const group = this.#groups.get(groupId) ?? { senders: new Map<string, SenderRun>(), replyTimes: [] }
        // The HTTP wait window can merge several copies of the same address into one turn.
        const lines = input.text.normalize('NFKC').split('\n').map(normalizeUtterance).filter(Boolean)
        const distinctLines = lines.filter((line, i) => line !== lines[i - 1])
        const fingerprint = createHash('sha256').update(distinctLines.join('\n')).digest('hex')
        const previous = group.senders.get(senderId)
        const sameRun = previous?.fingerprint === fingerprint && now - previous.at < CONDUCT_RULE.repeatWindowMs
        const consecutive = sameRun ? Math.min(previous.consecutive + 1, CONDUCT_RULE.maxRepeatedAddresses + 1) : 1
        remember(group.senders, senderId, { fingerprint, consecutive, at: now }, CONDUCT_RULE.maxSendersPerGroup)
        group.replyTimes = group.replyTimes.filter(at => now - at < CONDUCT_RULE.groupWindowMs)
        const decision = decideConduct(input, { consecutive, repliesInWindow: group.replyTimes.length })
        if (decision.action === 'reply') group.replyTimes.push(now)
        remember(this.#groups, groupId, group, CONDUCT_RULE.maxGroups)
        return decision
    }
}
