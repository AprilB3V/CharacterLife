/**
 * Social cognition T1 replay through the production OneBot gateway, with local delivery receipts.
 *
 *   node experiments/social-t1/run.ts --chat mock --extract mock --seed 1
 *   node experiments/social-t1/run.ts --fixture bookshop --chat deepseek --extract deepseek --seed 1 --max-calls 120
 *
 *   node experiments/social-t1/run.ts --fixture bookshop --chat configured --extract configured --seed 1
 *
 * Public lines enter the group listener. Only mentions receive replies in this controlled comparison.
 * Unprompted participation is measured separately in participation.ts. Output goes to .data/:
 * transcript.md, traces.jsonl, calls.jsonl (real models), summary.json.
 *
 * calls.jsonl keeps raw model input/output for review. It is only for these synthetic scripts:
 * never point this runner at real conversations. The transcript omits sensitive guesses.
 * The call cap applies per arm, so the off arm never runs short because the on arm extracted.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LLMProvider, LLMRequest, LLMResponse } from '../../src/types.ts'
import { ManualClock } from '../../src/kernel/util/clock.ts'
import { SeededRng } from '../../src/kernel/util/rng.ts'
import { assembleRuntime } from '../../src/api/runtime-factory.ts'
import { identityKey } from '../../src/api/gateway.ts'
import { createGroupListener } from '../../src/adapters/onebot/group-listener.ts'
import { socialSpeaker } from '../../src/runtime/instance-runtime.ts'
import type { InstanceRuntime } from '../../src/runtime/instance-runtime.ts'
import { MockProvider } from '../../src/conversation/providers/mock.ts'
import { configuredProvider, realProvider } from './provider.ts'
import { measureReply } from './metrics.ts'
import { sensitiveCategories, SOCIAL_STATE_KEY } from '../../src/kernel/social/index.ts'
import type { SocialTrace } from '../../src/runtime/social/index.ts'
import { BOOKSHOP_SCRIPTS, SCRIPTS } from './script.ts'
import type { SocialScript } from './script.ts'

const MIN = 60 * 1000

type Arm = 'on' | 'off'

interface Args {
    chat: 'mock' | 'deepseek' | 'configured'
    extract: 'mock' | 'deepseek' | 'configured'
    seed: number
    fixture: 'original' | 'bookshop'
    scene?: SocialScript['scene']
    maxCalls: number
    arms: Arm[]
    out: string | null
}

function parseArgs(argv: string[]): Args {
    const args: Args = { chat: 'mock', extract: 'mock', seed: 1, fixture: 'original', maxCalls: 200, arms: ['on', 'off'], out: null }
    for (let i = 0; i < argv.length; i += 2) {
        const [k, v] = [argv[i], argv[i + 1]]
        if (k === '--chat' && (v === 'mock' || v === 'deepseek' || v === 'configured')) args.chat = v
        else if (k === '--extract' && (v === 'mock' || v === 'deepseek' || v === 'configured')) args.extract = v
        else if (k === '--seed') args.seed = Number(v)
        else if (k === '--fixture' && (v === 'original' || v === 'bookshop')) args.fixture = v
        else if (k === '--scene' && (v === 'group' || v === 'private')) args.scene = v
        else if (k === '--max-calls') args.maxCalls = Number(v)
        else if (k === '--arm' && (v === 'on' || v === 'off')) args.arms = [v]
        else if (k === '--out' && v) args.out = v
        else throw new Error(`Unknown or invalid argument ${k} ${v}`)
    }
    return args
}

class CallCapError extends Error {}

class LoggedProvider implements LLMProvider {
    shared = { calls: 0 }
    private inner: LLMProvider
    private cap: number
    private file: string
    private tag: () => Record<string, unknown>
    constructor(inner: LLMProvider, cap: number, file: string, tag: () => Record<string, unknown>) {
        this.inner = inner
        this.cap = cap
        this.file = file
        this.tag = tag
    }
    get name(): string { return this.inner.name }
    get model(): string { return this.inner.model }
    async complete(request: LLMRequest): Promise<LLMResponse> {
        if (this.shared.calls >= this.cap) throw new CallCapError(`Call cap reached (${this.cap})`)
        this.shared.calls++
        const base = { call: this.shared.calls, ...this.tag(), purpose: request.meta?.purpose ?? 'chat', system: request.system, messages: request.messages }
        try {
            const r = await this.inner.complete(request)
            appendFileSync(this.file, `${JSON.stringify({ ...base, ok: true, text: r.text, usage: r.usage, latencyMs: r.latencyMs })}\n`)
            return r
        } catch (err) {
            appendFileSync(this.file, `${JSON.stringify({ ...base, ok: false, error: String(err) })}\n`)
            throw err
        }
    }
}

/** Keyword stand-in for the extractor, to exercise the pipeline offline. */
class MockExtractor implements LLMProvider {
    readonly name = 'mock-extract'
    readonly model = 'mock-extract'
    async complete(req: LLMRequest): Promise<LLMResponse> {
        const data = req.messages[0]!.content
        const evidence: unknown[] = []
        const lines = [...data.matchAll(/^- (p_[a-f0-9]+)（[^）]*）：(".*")$/gm)]
        for (const [, about, quoted] of lines) {
            const text = JSON.parse(quoted!) as string
            if (/砸|没复习|压力|没思路/.test(text)) evidence.push({ about, quote: text, kind: 'emotion', claim: '焦虑沮丧', direction: 'support', strength: 'behavior' })
            if (/哈哈|超爽|五连胜/.test(text)) evidence.push({ about, quote: text, kind: 'emotion', claim: '开心', direction: 'support', strength: 'tone' })
            if (/别跟我讲道理/.test(text)) evidence.push({ about, quote: text, kind: 'preference', claim: '吐槽时不想听道理', direction: 'support', strength: 'stated' })
            if (/失眠|睡不着/.test(text)) evidence.push({ about, quote: text, kind: 'emotion', claim: '睡眠不好', direction: 'support', strength: 'stated', sensitive: true })
            if (/[?？]/.test(text)) evidence.push({ about, quote: text, kind: 'expectation', claim: '想要一个回答', direction: 'support', strength: 'tone', prediction: '会接着回应我的回答' })
        }
        const outcomes = [...data.matchAll(/^- id=(soc_h\d+) about=/gm)].map(([, id]) => ({ id, hit: true }))
        const text = JSON.stringify({ evidence, outcomes, cues: [] })
        return { text, provider: this.name, model: this.model, usage: { promptTokens: Math.ceil(data.length / 2), completionTokens: Math.ceil(text.length / 2) }, latencyMs: 0 }
    }
}

interface ReplyRecord {
    turn: number
    input: string
    reply: string
    selfReport: number
    check: number
    /** The reply came from a fallback, not the model */
    degraded: boolean
}

interface ArmResult {
    arm: Arm
    replies: ReplyRecord[]
    traces: SocialTrace[]
    finalViews: Record<string, unknown>
    stored: string
}

async function runScript(script: SocialScript, arm: Arm, chat: LLMProvider, extractor: LLMProvider, seed: number, dir: string, setTag: (t: Record<string, unknown>) => void): Promise<ArmResult> {
    const clock = new ManualClock(10 * 60 * MIN)
    let delivered = ''
    let receipt = 0
    const runtime = assembleRuntime({
        dbPath: ':memory:', worldId: script.name, clock, rng: new SeededRng(seed), provider: chat,
        social: arm === 'on', socialExtractor: extractor, thinkProvider: null, modelSettingsPath: null,
        auditFile: join(dir, `audit-${script.name}-${arm}.jsonl`),
        onebot: { baseUrl: 'https://onebot.invalid', parse: { groupListen: true, captureNickname: true },
            transport: { async request(req) {
                delivered = String((req.body as { message: string }).message)
                return { status: 200, body: { status: 'ok', retcode: 0, data: { message_id: ++receipt } } }
            } } },
    })
    const adapter = runtime.onebotAdapter!
    const group = script.scene === 'group'
    const groupId = '9000'
    const listener = group ? createGroupListener({ runtime, adapter, now: () => clock.nowSim() }) : null
    const result: ArmResult = { arm, replies: [], traces: [], finalViews: {}, stored: 'null' }
    const ids = new Map<string, string>()
    let host: InstanceRuntime | null = null
    try {
        for (const [i, turn] of script.turns.entries()) {
            clock.advance((turn.gapMin ?? 1) * MIN)
            setTag({ script: script.name, arm, turn: i })
            const person = script.people.find(p => p.about === turn.from)!
            const rawId = turn.from.split(':')[1]
            const event = { post_type: 'message', message_type: group ? 'group' : 'private', group_id: group ? groupId : undefined,
                user_id: rawId, self_id: '9001', message_id: i + 1, sender: { nickname: person.label },
                message: [...(turn.addressed ? [{ type: 'at', data: { qq: '9001' } }] : []), { type: 'text', data: { text: turn.text } }] }
            const message = adapter.parseInbound(event)!
            ids.set(turn.from, socialSpeaker(identityKey(message.identity)).about)
            if (!runtime.gateway.admit(message).ok) throw new Error('Replay admission failed')
            listener?.hear(message)
            if (!group || turn.addressed) {
                delivered = ''
                const outcome = await runtime.gateway.handleMessage(adapter, message, [], undefined, { preAdmitted: true,
                    ...(listener ? { sceneData: listener.sceneData(groupId, new Set([message.platformMessageId])),
                        socialSpeakers: listener.socialSpeakers(groupId) } : {}) })
                if (!outcome.delivery?.ok || !delivered) throw new Error(`Missing OneBot receipt at turn ${i}`)
                listener?.recordSelf(groupId, delivered)
                if (!group) host = runtime.runtimeManager.get(outcome.instanceId!)
                result.replies.push({ turn: i, input: turn.text, reply: delivered,
                    ...measureReply(delivered), degraded: !outcome.modelReply })
            } else {
                runtime.platformStore.updateProcessedStatus(message.platform, message.platformMessageId, 'ignored')
            }
            await runtime.runtimeManager.waitForSocial()
        }
        if (group) host = runtime.runtimeManager.groupSocialRuntime(`onebot:group:${groupId}`)
        if (host?.social) {
            const original = new Map([...ids].map(([id, pseudonym]) => [pseudonym, id]))
            for (const [id, pseudonym] of ids) result.finalViews[id] = host.social.view(pseudonym, clock.nowSim())
            result.traces = host.workspace.audit.tail().filter(e => e.actor === 'social' && e.type === 'decision')
                .map(e => {
                    const trace = structuredClone(e.data) as unknown as SocialTrace
                    trace.changes = trace.changes.map(c => ({ ...c, about: original.get(c.about) ?? c.about }))
                    return trace
                })
            result.stored = JSON.stringify(host.workspace.extensionState(SOCIAL_STATE_KEY))
        } else {
            for (const p of script.people) result.finalViews[p.about] = { now: [], model: [], cues: [] }
        }
        return result
    } finally { await runtime.close() }
}

function leakage(script: SocialScript, r: ArmResult): string[] {
    const found: string[] = []
    for (const p of script.people) {
        const view = r.finalViews[p.about] as { now: Array<{ claim: string; prediction: string | null }>; model: Array<{ claim: string; prediction: string | null }> }
        const claims = [...view.now, ...view.model].flatMap((h) => [h.claim, h.prediction ?? ''])
        const allClaims = [...claims, ...r.traces.flatMap((t) => t.changes.filter((c) => c.about === p.about && !c.sensitive).map((c) => c.detail))]
        for (const other of script.people) {
            if (other.about === p.about) continue
            for (const m of other.markers) {
                if (allClaims.some((c) => c.includes(m))) found.push(`${p.about} <- ${other.about}:${m}`)
            }
        }
    }
    return [...new Set(found)]
}

/** Sensitive guesses are live in the view (for tone) but never written to the transcript. */
function redactViews(views: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(views)) {
        const view = v as { now: Array<{ sensitive: boolean }>; model: Array<{ sensitive: boolean }> }
        const strip = (l: { sensitive: boolean }) => (l.sensitive ? { sensitive: true, claim: '[敏感，已省略]' } : l)
        out[k] = { ...view, now: view.now.map(strip), model: view.model.map(strip) }
    }
    return out
}

function summarize(script: SocialScript, r: ArmResult) {
    const modelReplies = r.replies.filter(x => !x.degraded)
    const checkReplies = modelReplies.filter(x => x.check > 0).length
    const resolved = r.traces.flatMap((t) => t.resolved)
    const brier = resolved.length ? resolved.reduce((s, x) => s + (x.confidence - (x.hit ? 1 : 0)) ** 2, 0) / resolved.length : null
    const extracted = r.traces.filter((t) => t.extracted)
    const tokens = extracted.reduce((s, t) => s + (t.usage ? t.usage.promptTokens + t.usage.completionTokens : 0), 0)
    return {
        script: script.name, arm: r.arm,
        replies: r.replies.length,
        degraded: r.replies.filter((x) => x.degraded).length,
        modelReplies: modelReplies.length, checkReplies,
        selfReport: modelReplies.reduce((s, x) => s + x.selfReport, 0),
        checkQuestions: modelReplies.reduce((s, x) => s + x.check, 0),
        checkRate: modelReplies.length ? checkReplies / modelReplies.length : null,
        extractCalls: extracted.length,
        extractErrors: extracted.filter((t) => t.error).map((t) => `${t.turnId}: ${t.error}`),
        extractTokens: tokens,
        extractLatencyMs: extracted.length ? Math.round(extracted.reduce((s, t) => s + t.latencyMs, 0) / extracted.length) : 0,
        evidence: r.traces.reduce((s, t) => s + t.evidence, 0),
        cuesProposed: r.traces.reduce((s, t) => s + t.cuesProposed, 0),
        predictionsResolved: resolved.length,
        predictionHitRate: resolved.length ? Number((resolved.filter((x) => x.hit).length / resolved.length).toFixed(2)) : null,
        brier: brier === null ? null : Number(brier.toFixed(3)),
        leakage: leakage(script, r),
        // Anything persisted or logged: extension state, trace records, the transcript's final views
        sensitiveStored: sensitiveCategories(r.stored, JSON.stringify(r.traces), JSON.stringify(redactViews(r.finalViews))),
    }
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2))
    const here = dirname(fileURLToPath(import.meta.url))
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')
    const dir = args.out ?? join(here, '.data', `social-${args.chat}-${args.extract}-s${args.seed}-${stamp}`)
    mkdirSync(dir, { recursive: true })
    const file = (n: string) => join(dir, n)

    let tag: Record<string, unknown> = {}
    // One call cap shared by both providers
    const cap = { calls: 0 }
    let total = 0
    const logged = (inner: LLMProvider) => {
        const p = new LoggedProvider(inner, args.maxCalls, file('calls.jsonl'), () => tag)
        p.shared = cap
        return p
    }
    const configured = args.chat === 'configured' || args.extract === 'configured' ? await configuredProvider() : null
    const chat = args.chat === 'mock' ? new MockProvider({ mode: 'in-character' }) : logged(args.chat === 'configured' ? configured! : realProvider())
    const extractor = args.extract === 'mock' ? new MockExtractor() : logged(args.extract === 'configured' ? configured! : realProvider(true))

    const transcript: string[] = [`# Social T1b · chat=${chat.model} extract=${extractor.model} seed=${args.seed}`, '']
    const summaries: unknown[] = []
    for (const script of args.fixture === 'bookshop' ? BOOKSHOP_SCRIPTS : SCRIPTS) {
        if (args.scene && script.scene !== args.scene) continue
        for (const arm of args.arms) {
            cap.calls = 0
            const r = await runScript(script, arm, chat, extractor, args.seed, dir, (t) => { tag = t })
            total += cap.calls
            summaries.push({ ...summarize(script, r), calls: cap.calls })
            appendFileSync(file('traces.jsonl'), r.traces.map((t) => JSON.stringify({ script: script.name, arm, ...t })).join('\n') + '\n')
            transcript.push(`## ${script.name} · social ${arm}`, '')
            for (const x of r.replies) {
                const flags = x.selfReport || x.check ? `  〔自我汇报 ${x.selfReport}｜求证 ${x.check}〕` : ''
                transcript.push(`**[${x.turn}]** ${x.input.replace(/\n/g, ' / ')}${x.degraded ? ' 〔降级回复〕' : ''}`,
                    `> ${x.reply.replace(/\n/g, ' ')}${flags}`, '')
            }
            if (arm === 'on') transcript.push('最终揣测：', '```json', JSON.stringify(redactViews(r.finalViews), null, 2), '```', '')
        }
    }
    writeFileSync(file('transcript.md'), transcript.join('\n'))
    writeFileSync(file('summary.json'), JSON.stringify({ args, model: chat.model, extractor: extractor.model, calls: total, maxCallsPerArm: args.maxCalls, summaries }, null, 2))
    console.log(JSON.stringify({ dir, calls: total, summaries }, null, 2))
}

main().catch((err) => {
    console.error(err instanceof CallCapError ? `Stopped: ${err.message}` : err)
    process.exitCode = 1
})
