import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createSandbox, runSandbox, SHEN_RULE_MIND } from '../../experiments/sandbox/scenario.ts'
import { RuleMind } from '../../src/kernel/cycle/mind.ts'
import type { Mind, MindInput } from '../../src/kernel/cycle/mind.ts'
import { LlmMind } from '../../src/kernel/cycle/llm-mind.ts'
import { CONVERSATION_ACTOR, OWNER_ACTOR, PolicyEngine, RUNTIME_ACTOR } from '../../src/kernel/policy/policy.ts'
import { Integrity, Ledger } from '../../src/kernel/integrity/index.ts'
import { SelfEvolution, entryAt, resolveSelfCheck } from '../../src/kernel/semantics/self-evolution.ts'
import type { SelfEvidence, SelfProposal } from '../../src/kernel/semantics/self-evolution.ts'
import { DAY, HOUR, ManualClock } from '../../src/kernel/util/clock.ts'
import { shenZhiweiProfile } from '../../examples/characters/shen-zhiwei.ts'
import type { LLMRequest } from '../../src/types.ts'
import { join } from 'node:path'
import { createRig, freshDir, cleanupDirs, openSession } from '../cross_session/helpers.ts'
import { CharacterDatabase } from '../../src/persistence/database.ts'
import { CharacterPersistence } from '../../src/persistence/store.ts'
import { ConversationService } from '../../src/conversation/service.ts'
import { SpyProvider } from '../helpers.ts'
import { MockProvider } from '../../src/conversation/providers/mock.ts'

const KEY = 'repair(old_book)'
const TOPICS = [{ key: KEY, interest: '修书', selfBelief: '我能修书' }]
const AGENT = shenZhiweiProfile.id

function issue(integrity: Integrity, id: string, actor = AGENT, source = 'autonomy', instanceId = 'test') {
    const auth = integrity.registerAuthority(OWNER_ACTOR, 'world', ['world.action'])
    assert.ok(auth.ok)
    const action = { verb: 'repair', target: 'old_book' }
    const ref = 'action-' + id
    assert.ok(integrity.intent(actor, ref, { ...action, source, instanceId }).ok)
    assert.ok(integrity.issueFact(auth.token, { scope: 'world.action', intentRef: ref,
        content: { ...action, actionId: ref, eventId: id, result: 'succeeded' } }).ok)
}

function rig() {
    const clock = new ManualClock()
    const integrity = new Integrity({ clock })
    const policy = new PolicyEngine()
    const evolution = new SelfEvolution(integrity, policy, AGENT, () => clock.nowSim())
    assert.ok(integrity.registerSeedStream('world', 'world', 'fixture').ok)
    evolution.configure('test', TOPICS, shenZhiweiProfile)
    return { clock, integrity, policy, evolution }
}

const proposal: SelfProposal = {
    layer: 'interest', key: KEY, direction: 1, evidenceRefs: ['e1', 'e2'], reason: '我重复做了这件事',
}

describe('Self evolution V0.1', () => {
    it('only matched, settled autonomous facts of this instance create opportunities', () => {
        const { integrity, evolution } = rig()
        issue(integrity, 'foreign', 'someone-else')
        issue(integrity, 'other-instance', AGENT, 'autonomy', 'other')
        issue(integrity, 'chat', AGENT, 'conversation')
        issue(integrity, 'e1')
        assert.equal(evolution.opportunity(), null)
        issue(integrity, 'e2')
        const offer = evolution.opportunity()!
        assert.deepEqual(offer.evidence.map(e => e.eventId), ['e1', 'e2'])
        assert.equal(evolution.reflect(CONVERSATION_ACTOR, offer, proposal), 'CAPABILITY_MISSING')
        assert.equal(evolution.reflect(RUNTIME_ACTOR, offer, { ...proposal, evidenceRefs: ['e1', 'foreign'] }), 'INVALID_EVIDENCE')
        assert.equal(evolution.opportunity(), null)
        assert.deepEqual(evolution.entries(), [])
    })

    it('rejects protected layers and lets the Mind decline a fresh periodic review', () => {
        const { clock, integrity, evolution } = rig()
        issue(integrity, 'e1')
        clock.advance(DAY)
        const offer = evolution.opportunity()!
        assert.equal(offer.trigger, 'periodic')
        assert.equal(evolution.reflect(RUNTIME_ACTOR, offer, { ...proposal, layer: 'persona' }), 'PROTECTED_LAYER')
        clock.advance(DAY)
        assert.equal(evolution.reflect(RUNTIME_ACTOR, evolution.opportunity()!, null), 'NOOP')
        assert.deepEqual(evolution.verifyReplay(), { ok: true, checks: 0 })
        assert.deepEqual(evolution.entries(), [])
    })

    it('retries failed storage once, ignores model-supplied numbers and rejects stale/reordered batches', () => {
        const { integrity, evolution } = rig()
        issue(integrity, 'e1')
        issue(integrity, 'e2')
        const offer = evolution.opportunity()!
        const p = { ...proposal, evidenceRefs: ['e2', 'e1'], dc: 0, roll: 20, strength: 100 }
        const size = integrity.ledger.size
        integrity.ledger.setSink({ onAppend() { throw new Error('disk full') }, onErase() {} })
        assert.throws(() => evolution.reflect(RUNTIME_ACTOR, offer, p), /disk full/)
        assert.equal(integrity.ledger.size, size)
        integrity.ledger.setSink(null)
        assert.equal(evolution.reflect(RUNTIME_ACTOR, offer, p), 'CHECKED')
        const stored = integrity.ledger.content(integrity.ledger.size) as { check: { dc: number }; proposal: SelfProposal }
        assert.equal(stored.check.dc, 9)
        assert.deepEqual(stored.proposal, proposal)
        assert.equal(evolution.reflect(RUNTIME_ACTOR, offer, { ...p, layer: 'selfBelief' }), 'STALE_EVIDENCE')
        assert.deepEqual(evolution.verifyReplay(), { ok: true, checks: 1 })
    })

    it('an erased fact or authority invalidates an outstanding offer; damaged restored ledgers fail closed', () => {
        for (const kind of ['fact', 'authority_registered']) {
            const { clock, integrity, policy, evolution } = rig()
            issue(integrity, 'e1')
            issue(integrity, 'e2')
            const offer = evolution.opportunity()!
            assert.ok(integrity.erase(OWNER_ACTOR, integrity.ledger.records({ kind })[0]!.seq, 'remove').ok)
            assert.equal(evolution.reflect(RUNTIME_ACTOR, offer, proposal), 'STALE_EVIDENCE')
            const dump = integrity.ledger.export()
            const contents = new Map(dump.contents)
            contents.set(1, 'changed')
            const restored = Ledger.restore({ clock }, dump.records, contents)
            assert.equal(restored.verification.ok, false)
            const cold = new SelfEvolution(new Integrity({ clock, ledger: restored.ledger }), policy, AGENT, () => DAY)
            assert.deepEqual(cold.entries(), [])
            assert.equal(cold.opportunity(), null)
        }
    })

    it('uses deterministic dice, decaying pressure, cooldown, reversal DC, per-day caps and probation', () => {
        const evidence: SelfEvidence[] = [{ eventId: 'e1', result: 'succeeded' }, { eventId: 'e2', result: 'succeeded' }]
        const input = { proposal, evidence, now: HOUR, affinity: 0, worldSeed: 's', instanceId: 'i', spent: 0 }
        const checks = Array.from({ length: 128 }, (_, i) => resolveSelfCheck({ ...input, worldSeed: String(i) }))
        const failure = checks.find(c => c.code === 'CHECKED' && c.roll === 1)
        const great = checks.find(c => c.code === 'CHECKED' && c.roll === 20)
        const success = checks.find(c => c.code === 'CHECKED' && c.tier === 'success')
        assert.ok(failure?.code === 'CHECKED' && great?.code === 'CHECKED' && success?.code === 'CHECKED')
        assert.equal(failure.delta, 0)
        assert.equal(failure.next.entry, null)
        assert.equal(great.delta, 15)
        assert.equal(success.delta, 10)
        const boosted = resolveSelfCheck({ ...input, now: 2 * HOUR, track: failure.next })
        const decayed = resolveSelfCheck({ ...input, now: 7 * HOUR, track: failure.next })
        assert.ok(boosted.code === 'CHECKED' && decayed.code === 'CHECKED')
        assert.deepEqual([boosted.pressureBonus, decayed.pressureBonus], [1, 0])
        assert.equal(resolveSelfCheck({ ...input, track: great.next }).code, 'COOLDOWN')
        assert.equal(resolveSelfCheck({ ...input, spent: 30 }).code, 'LIMIT_REACHED')
        const reverse = resolveSelfCheck({ ...input, track: great.next, now: 2 * HOUR,
            proposal: { ...proposal, direction: -1 }, evidence: evidence.map(e => ({ ...e, result: 'failed' })) })
        assert.ok(reverse.code === 'CHECKED')
        assert.equal(reverse.dc, 12)
        assert.equal(entryAt(great.after, HOUR + DAY)?.level, 10)
        assert.equal(entryAt(great.after, HOUR + 3 * DAY), null)
        const modes = [1, 2, 3].map(n => resolveSelfCheck({ ...input, evidence: Array.from({ length: n },
            (_, i) => ({ eventId: 'evt-' + i, result: 'succeeded' })) }))
        assert.deepEqual(modes.map(c => c.code === 'CHECKED' && [c.mode, c.rolls.length]),
            [['disadvantage', 2], ['normal', 1], ['advantage', 2]])
        assert.deepEqual(resolveSelfCheck(input), resolveSelfCheck({ ...input, evidence: [...evidence].reverse() }))
    })

    it('recovers Self after the last snapshot from SQLite and supplies it to the next chat turn', async t => {
        const file = join(freshDir(), 'self.db')
        const rig = createRig({ file })
        t.after(cleanupDirs)
        const a = openSession(rig)
        a.saveSnapshot()
        const integrity = a.workspace.integrity!
        assert.ok(integrity.registerSeedStream('world', 'world', 'fixture').ok)
        const evolution = a.workspace.self.evolution!
        evolution.configure(rig.instance.id, TOPICS, a.workspace.profile)
        let lastOffer
        for (let i = 0; i < 8 && !evolution.entries().length; i++) {
            const ids = [`a${i}`, `b${i}`]
            for (const id of ids) issue(integrity, id, AGENT, 'autonomy', rig.instance.id)
            lastOffer = evolution.opportunity()!
            assert.equal(evolution.reflect(RUNTIME_ACTOR, lastOffer, { ...proposal, evidenceRefs: ids }), 'CHECKED')
        }
        assert.ok(lastOffer && evolution.entries().length)
        const before = JSON.stringify(evolution.entries())
        rig.db.close()

        const db = new CharacterDatabase(file)
        try {
            const b = openSession({ ...rig, db, persistence: new CharacterPersistence(db) })
            const restored = b.workspace.self.evolution!
            assert.equal(JSON.stringify(restored.entries()), before)
            assert.equal(restored.reflect(RUNTIME_ACTOR, lastOffer, proposal), 'STALE_EVIDENCE')
            assert.deepEqual(restored.verifyReplay(), evolution.verifyReplay())
            const provider = new SpyProvider(new MockProvider())
            const chat = new ConversationService({ workspace: b.workspace, clock: rig.clock, ids: rig.ids, provider })
            await chat.send('今天过得怎么样？')
            assert.ok(provider.lastRequest?.messages.some(m => m.content.includes('兴趣：修书')))
            assert.ok(!provider.lastRequest?.system.includes('近期形成的自我认识'))
        } finally {
            db.close()
        }
    })

    it('learns through real runner actions and changes the next choice with all other inputs held fixed', async () => {
        let probe: MindInput | undefined
        const baseline = new RuleMind(SHEN_RULE_MIND)
        const mind: Mind = { name: 'record-input', async decide(input) {
            if (input.learnedSelf?.some(e => e.key === KEY && e.layer === 'interest')) probe = input
            return baseline.decide(input)
        } }
        const sb = createSandbox({ mind, condition: 'B', seed: 1, selfEvolution: true })
        await runSandbox(sb, { hours: 48 })
        const evolution = sb.agent.self.evolution!
        assert.ok(evolution.entries().some(e => e.status === 'established' && e.layer === 'selfBelief'))
        assert.ok(probe)
        const input = { ...probe, drives: null, recentOutcomes: [],
            situation: { ...probe.situation, affords: [KEY, 'rest(bed)'] } }
        const config = { ...SHEN_RULE_MIND, routine: ['rest(bed)'] }
        assert.equal((await new RuleMind(config).decide(input)).action?.verb, 'repair')
        assert.equal((await new RuleMind(config).decide({ ...input, learnedSelf: [] })).action?.verb, 'rest')
        const replay = evolution.verifyReplay()
        assert.ok(replay.ok && replay.checks > 1)
        assert.deepEqual(sb.agent.profile, shenZhiweiProfile)
    })

    it('uses an LLM proposal in the normal wake while keeping learned Self in the data message', async () => {
        const requests: LLMRequest[] = []
        const mind = new LlmMind({ provider: {
            name: 'test', model: 'test', async complete(req) {
                requests.push(req)
                const data = req.messages[0]!.content
                const refs = [...data.matchAll(/^- \[(tw_\d+)\] 成功$/gm)].map(m => m[1]!)
                const text = JSON.stringify({ thought: '', action: { verb: 'repair', target: 'old_book' },
                    selfProposal: refs.length ? { ...proposal, evidenceRefs: refs } : null })
                return { provider: 'test', model: 'test', text, usage: { promptTokens: 1, completionTokens: 1 }, latencyMs: 0 }
            },
        } })
        const sb = createSandbox({ mind, seed: 1, condition: 'B', selfEvolution: true })
        await runSandbox(sb, { hours: 14 })
        assert.ok(requests.some(r => r.system.includes('selfProposal')))
        assert.ok(requests.some(r => r.messages[0]!.content.includes('近期形成的自我认识')))
        assert.ok(requests.every(r => !r.system.includes('近期形成的自我认识')))
        assert.ok(sb.agent.self.evolution!.verifyReplay().checks > 0)
    })
})
