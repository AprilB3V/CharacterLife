import type { RuntimeBundle } from '../../api/runtime-factory.ts'
import { contentHash } from '../../kernel/integrity/canonical.ts'
import { OWNER_ACTOR, RUNTIME_ACTOR } from '../../kernel/policy/policy.ts'
import type { MessageDeliveryResult, NormalizedMessage } from '../protocol.ts'

const DEFAULT_WEIGHT = 0.6
const MAX_INTERESTS = 32

/** Optional operator overrides. The model only selects a catalog id, never a weight. */
export function parseInterestWeights(raw?: string): Record<string, number> {
    if (!raw?.trim()) return {}
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('兴趣权重需要 JSON 对象')
    for (const [label, weight] of Object.entries(value)) {
        if (!label.trim() || label !== label.trim() || label.length > 80 || /[\r\n]/.test(label) ||
            typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
            throw new Error('兴趣需要单行名称，权重范围为 0 到 1')
        }
    }
    return value as Record<string, number>
}

/** Shared by this bot's listening groups. Only catalog topics and hashed delivery references are stored. */
function openTopicLedger(runtime: RuntimeBundle, labels: readonly string[]) {
    const { template, persistence, runtimeManager, clock } = runtime
    const instanceId = 'onebot_self_' + contentHash(template.profile.id).slice(0, 24)
    persistence.createInstance({
        id: instanceId, template, playerId: 'onebot:group-self', worldId: 'onebot:groups',
        label: `${template.profile.name} · 群聊兴趣`,
    }, instanceId, clock.nowWall().toISOString())
    const { workspace } = runtimeManager.get(instanceId)
    const integrity = workspace.integrity!
    const evolution = workspace.self.evolution!
    const topics = labels.map(label => {
        const target = contentHash(label).slice(0, 24)
        return { label, target, key: `join_topic(${target})`, interest: label,
            selfBelief: `我能参与关于${label}的讨论`, seedAnchors: [label] }
    })
    const seed = integrity.registerSeedStream('onebot', 'world', instanceId)
    if (!seed.ok) throw new Error(seed.code)
    evolution.configure(instanceId, topics, workspace.profile, true)
    const authority = integrity.registerAuthority(OWNER_ACTOR, 'onebot-delivery', ['world.action'])
    if (!authority.ok) throw new Error(authority.code)

    function reflect(): void {
        const offer = evolution.opportunity()
        if (!offer) return
        evolution.reflect(RUNTIME_ACTOR, offer, {
            layer: 'interest', key: offer.key, direction: 1, reason: '自主参与该话题并收到网关投递确认',
            evidenceRefs: offer.evidence.map(e => e.eventId),
        })
    }

    return {
        entries() {
            reflect()
            return evolution.entries()
        },
        plan(label: string | undefined, message: NormalizedMessage) {
            const topic = topics.find(t => t.label === label)
            if (!topic) return null
            const actionId = contentHash(['onebot:join', message.sceneId, message.platformMessageId])
            const action = { verb: 'join_topic', target: topic.target }
            const intent = integrity.intent(template.profile.id, actionId, { ...action, source: 'autonomy', instanceId })
            if (!intent.ok) return null
            return (delivery: MessageDeliveryResult) => {
                if (!delivery.ok || delivery.queued || !delivery.platformMessageId) return
                const eventId = contentHash(['onebot:sent', message.sceneId, delivery.platformMessageId])
                const fact = integrity.issueFact(authority.token, { scope: 'world.action', intentRef: actionId,
                    content: { ...action, actionId, eventId, result: 'succeeded' } })
                if (fact.ok) reflect()
            }
        },
    }
}

export function createGroupInterests(runtime: RuntimeBundle, weights: Readonly<Record<string, number>> = {},
    warn: (reason: string) => void = () => {}) {
    const labels = [...new Set([...Object.keys(weights), ...runtime.template.profile.interests]
        .map(s => s.trim()).filter(s => s.length > 0 && s.length <= 80 && !/[\r\n]/.test(s)))].slice(0, MAX_INTERESTS).sort()
    const configured = labels.map(label => ({ label, weight: Object.hasOwn(weights, label) ? weights[label]! : DEFAULT_WEIGHT }))
    let ledger: ReturnType<typeof openTopicLedger> | undefined
    try {
        if (labels.length) ledger = openTopicLedger(runtime, labels)
    } catch {
        warn('SELF_LEDGER_UNAVAILABLE')
    }
    return {
        current() {
            if (!ledger) return configured
            try {
                const entries = ledger.entries()
                return configured.map(({ label, weight }) => {
                    const learned = entries.find(e => e.layer === 'interest' && e.label === label)
                    const gain = (learned?.level ?? 0) / 100 * (learned?.status === 'tentative' ? 0.5 : 1)
                    return { label, weight: weight === 0 ? 0 : weight + (1 - weight) * gain }
                })
            } catch {
                warn('SELF_READ_FAILED')
                return configured
            }
        },
        plan(label: string | undefined, message: NormalizedMessage) {
            try {
                const settle = ledger?.plan(label, message)
                if (settle) return (delivery: MessageDeliveryResult) => {
                    try { settle(delivery) } catch { warn('SELF_RECEIPT_FAILED') }
                }
            } catch {
                warn('SELF_INTENT_FAILED')
            }
            return null
        },
        get learning() { return !!ledger },
        size: labels.length,
    }
}
