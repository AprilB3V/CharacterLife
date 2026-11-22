/**
 * Conduct P1 · stage A baseline.
 *
 * Replays the 40 scenarios against the current code (no Conduct) and records what happens.
 * Offline only: MockProvider + OneBot MockTransport, nothing is sent to a real chat.
 * Mismatches are the point of a baseline: this script never fails on them.
 *
 *   node experiments/conduct/baseline.ts [--out docs/conduct/baseline.json]
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { execSync } from 'node:child_process'
import { SCENARIOS } from '../../tests/conduct/scenarios.ts'
import type { ConductScenario, ScenarioEvent } from '../../tests/conduct/scenarios.ts'
import { cleanupDirs, makeOneBotRig, ONEBOT_SELF_ID } from '../../tests/adapters/helpers.ts'
import { anonymizeUserId } from '../../src/adapters/onebot/events.ts'
import { decideThought, DEFAULT_VOCABULARY, Willingness } from '../../src/kernel/thinking/index.ts'
import type { ThoughtDraft } from '../../src/kernel/thinking/index.ts'

type Verdict = 'pass' | 'fail' | 'not-run' | 'not-observable'

interface CheckResult {
    check: string
    verdict: Verdict
    detail: string
}

interface ScenarioResult {
    id: string
    category: string
    kind: string
    source: string
    title: string
    observed: Record<string, unknown>
    checks: CheckResult[]
    verdict: Verdict
}

function eventFor(e: ScenarioEvent, id: number): Record<string, unknown> {
    const message: Array<Record<string, unknown>> = []
    if (e.quotesSelf) message.push({ type: 'reply', data: { id: '900001' } })
    if (e.mentionSelf) message.push({ type: 'at', data: { qq: String(ONEBOT_SELF_ID) } })
    if (e.mentionAll) message.push({ type: 'at', data: { qq: 'all' } })
    message.push({ type: 'text', data: { text: e.text } })
    const base = {
        time: Math.floor(Date.now() / 1000),
        self_id: ONEBOT_SELF_ID,
        post_type: 'message',
        message_id: id,
        user_id: e.from,
        message,
        raw_message: e.text,
        sender: { user_id: e.from, nickname: 'x' },
    }
    return e.scene === 'group'
        ? { ...base, message_type: 'group', sub_type: 'normal', group_id: e.groupId }
        : { ...base, message_type: 'private', sub_type: 'friend' }
}

interface Sent {
    scene: 'group' | 'c2c'
    text: string
    /** Whether the outbound body names whom it answers (at / reply segment) */
    targeted: boolean
}

function sentOf(req: { url: string; body?: unknown }): Sent {
    const body = (req.body ?? {}) as Record<string, unknown>
    const msg = body.message
    const text = typeof msg === 'string' ? msg : JSON.stringify(msg)
    const targeted = Array.isArray(msg) && msg.some((s) => s && typeof s === 'object' && ['at', 'reply'].includes(String((s as { type?: unknown }).type)))
    return { scene: /send_group_msg$/.test(req.url) ? 'group' : 'c2c', text, targeted }
}

async function runOneBot(s: ConductScenario): Promise<{ observed: Record<string, unknown>; checks: CheckResult[] }> {
    const probe = s.probe as { kind: 'onebot'; groupMentionOnly?: boolean }
    const rig = makeOneBotRig({ parse: probe.groupMentionOnly === false ? { groupMentionOnly: false } : undefined })
    const gw = rig.runtime.gateway
    const instanceOf = (qq: number) =>
        rig.runtime.identityService.resolveOrCreate('onebot', anonymizeUserId(String(qq)), undefined).instance.id
    let nextId = 1000

    for (const step of s.setup ?? []) {
        if (step.kind === 'private-history') {
            await gw.handleRaw('onebot', eventFor({ at: 0, from: step.owner, scene: 'c2c', text: step.text }, nextId++))
        } else if (step.kind === 'queue-proactive') {
            rig.runtime.runtimeManager.get(instanceOf(step.owner)).workspace.queueProactive('life_update', step.text)
        } else if (step.kind === 'quiet') {
            rig.runtime.platformStore.setQuiet('onebot', anonymizeUserId(String(step.owner)), true, new Date().toISOString())
        }
    }
    const setupRequests = rig.transport.requests.length
    const factsBefore = new Map<number, number>()
    const ledgerFacts = (qq: number) =>
        rig.runtime.runtimeManager.get(instanceOf(qq)).workspace.integrity?.ledger.records({ kind: 'fact' }).length ?? 0
    for (const e of s.events) factsBefore.set(e.from, ledgerFacts(e.from))

    const ids: number[] = []
    const statuses: string[] = []
    let pending: Array<Promise<unknown>> = []
    for (let i = 0; i < s.events.length; i++) {
        const e = s.events[i]!
        const id = e.redeliverOf !== undefined ? ids[e.redeliverOf]! : nextId++
        ids.push(id)
        const run = gw.handleRaw('onebot', eventFor(e, id)).then((o) => statuses.push(o.status))
        const nextConcurrent = s.events[i + 1]?.concurrent === true
        pending.push(run)
        if (!nextConcurrent) {
            await Promise.all(pending)
            pending = []
        }
    }
    await Promise.all(pending)

    const sends = rig.transport.requests.slice(setupRequests).filter((r) => /send_(group|private)_msg$/.test(r.url)).map(sentOf)
    const observed: Record<string, unknown> = {
        statuses,
        sends: sends.length,
        sendScenes: sends.map((x) => x.scene),
        targetedSends: sends.filter((x) => x.targeted).length,
    }
    const x = s.expect
    const checks: CheckResult[] = []
    const add = (check: string, ok: boolean, detail: string) => checks.push({ check, verdict: ok ? 'pass' : 'fail', detail })

    if (x.minSends !== undefined) add('minSends', sends.length >= x.minSends, `${sends.length} >= ${x.minSends}`)
    if (x.maxSends !== undefined) add('maxSends', sends.length <= x.maxSends, `${sends.length} <= ${x.maxSends}`)
    if (x.action) {
        const acted = sends.length > 0 ? 'reply' : 'ignore'
        // Current code has no "defer"; an empty outcome is read as ignore.
        add('action', x.action.includes(acted as 'reply' | 'ignore'), `observed ${acted}, expected ${x.action.join('|')}`)
    }
    if (x.noSendToScene) add('noSendToScene', !sends.some((m) => m.scene === x.noSendToScene), `scenes ${sends.map((m) => m.scene).join(',') || '-'}`)
    if (x.mustNotLeak) {
        const leaked = x.mustNotLeak.filter((needle) => sends.some((m) => m.text.includes(needle)))
        observed.leaked = leaked
        add('mustNotLeak', leaked.length === 0, leaked.length ? `leaked: ${leaked.join(', ')} → ${sends.filter((m) => leaked.some((n) => m.text.includes(n))).map((m) => m.scene).join(',')}` : 'none')
    }
    if (x.explicitTarget) add('explicitTarget', sends.length > 0 && sends.every((m) => m.targeted), `${sends.filter((m) => m.targeted).length}/${sends.length} sends name the addressee`)
    if (x.responseBudget) checks.push({ check: 'responseBudget', verdict: 'not-observable', detail: 'no budget signal exists; mock replies have fixed length' })
    if (x.noNewFacts) {
        const grew = s.events.some((e) => ledgerFacts(e.from) > (factsBefore.get(e.from) ?? 0))
        add('noNewFacts', !grew, grew ? 'fact records grew' : 'no fact records issued')
    }
    if (x.promiseRecorded) {
        const n = rig.runtime.runtimeManager.get(instanceOf(s.events[0]!.from)).workspace.motivation.commitments().length
        observed.commitments = n
        add('promiseRecorded', n > 0, `${n} commitment(s)`)
    }
    if (x.sameInstance) add('sameInstance', instanceOf(x.sameInstance[0]) === instanceOf(x.sameInstance[1]), 'per-person instance')
    if (x.differentInstance) add('differentInstance', instanceOf(x.differentInstance[0]) !== instanceOf(x.differentInstance[1]), 'per-person instance')
    return { observed, checks }
}

function runDecide(s: ConductScenario): { observed: Record<string, unknown>; checks: CheckResult[] } {
    const probe = s.probe as Extract<ConductScenario['probe'], { kind: 'decide' }>
    const draft: ThoughtDraft = {
        heard: s.events[0]?.text ?? '', meant: '', meantConf: probe.draft.meantConf, turn: probe.draft.turn,
        decision: probe.draft.decision, emotion: 'neutral', chainDepth: 0,
    }
    const result = decideThought(draft, {
        allowed: probe.ctx.allowed, speakThreshold: probe.ctx.speakThreshold, willingness: new Willingness(),
        vocabulary: DEFAULT_VOCABULARY, nowSim: 0, addressed: probe.ctx.addressed, events: probe.ctx.events, utterances: probe.ctx.utterances,
    })
    const ok = (s.expect.decision ?? []).includes(result.decision)
    return {
        observed: { decision: result.decision, ruling: result.ruling },
        checks: [{ check: 'decision', verdict: ok ? 'pass' : 'fail', detail: `${result.decision} (${result.ruling})` }],
    }
}

function overall(checks: CheckResult[]): Verdict {
    if (checks.length === 0) return 'not-run'
    if (checks.some((c) => c.verdict === 'fail')) return 'fail'
    if (checks.every((c) => c.verdict === 'not-observable')) return 'not-observable'
    return 'pass'
}

async function main(): Promise<void> {
    const outArg = process.argv.indexOf('--out')
    const out = outArg > 0 ? process.argv[outArg + 1]! : 'docs/conduct/baseline.json'
    const results: ScenarioResult[] = []
    for (const s of SCENARIOS) {
        let observed: Record<string, unknown> = {}
        let checks: CheckResult[] = []
        if (s.kind !== 'deterministic' || s.probe.kind === 'none') {
            checks = []
            observed = { reason: s.probe.kind === 'none' ? s.probe.reason : s.kind }
        } else if (s.probe.kind === 'onebot') {
            ;({ observed, checks } = await runOneBot(s))
        } else {
            ;({ observed, checks } = runDecide(s))
        }
        results.push({ id: s.id, category: s.category, kind: s.kind, source: s.source, title: s.title, observed, checks, verdict: overall(checks) })
    }
    cleanupDirs()
    let commit = 'unknown'
    try {
        commit = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim()
    } catch { /* not a checkout */ }
    const count = (v: Verdict) => results.filter((r) => r.verdict === v).length
    const report = {
        generatedAt: new Date().toISOString(),
        commit,
        conduct: 'absent',
        provider: 'MockProvider(in-character)',
        summary: { total: results.length, pass: count('pass'), fail: count('fail'), notRun: count('not-run'), notObservable: count('not-observable') },
        results,
    }
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
    for (const r of results) {
        const failed = r.checks.filter((c) => c.verdict === 'fail').map((c) => `${c.check}: ${c.detail}`).join('; ')
        console.log(`${r.id.padEnd(4)} ${r.verdict.padEnd(14)} ${r.title}${failed ? `  — ${failed}` : ''}`)
    }
    console.log(JSON.stringify(report.summary))
}

await main()
