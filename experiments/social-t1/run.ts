/**
 * Social cognition T1a replay: the same scripts with the social module on and off.
 *
 *   node experiments/social-t1/run.ts --chat mock --extract mock --seed 1
 *   node experiments/social-t1/run.ts --chat deepseek --extract deepseek --seed 1 --max-calls 120
 *
 * Group turns that do not address the character get no reply; their lines join the next reply
 * as earlier lines (like the companion's unanswered buffer). Output goes to .data/ (gitignored):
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
import { SequentialIdFactory } from '../../src/kernel/util/ids.ts'
import { SnapshotStore } from '../../src/kernel/storage/snapshot.ts'
import { AuditLog } from '../../src/kernel/policy/audit.ts'
import { CharacterWorkspace } from '../../src/runtime/workspace.ts'
import { ConversationService } from '../../src/conversation/service.ts'
import { MockProvider } from '../../src/conversation/providers/mock.ts'
import { DeepSeekProvider } from '../../src/conversation/providers/deepseek.ts'
import { reasoningBody } from '../../src/conversation/providers/reasoning.ts'
import { sensitiveCategories, SOCIAL_STATE_KEY } from '../../src/kernel/social/index.ts'
import { SocialRuntime } from '../../src/runtime/social/index.ts'
import type { SocialTrace, SpeakerInfo, TurnLine } from '../../src/runtime/social/index.ts'
import { shenZhiweiProfile, shenZhiweiVoice } from '../../examples/characters/shen-zhiwei.ts'
import { SCRIPTS } from './script.ts'
import type { SocialScript } from './script.ts'

const ARK_CODING_BASE_URL = 'https://ark.cn-beijing.volces.com/api/coding/v3'
const MODEL = 'deepseek-v4-1-flash'
const MIN = 60 * 1000

type Arm = 'on' | 'off'

interface Args {
    chat: 'mock' | 'deepseek'
    extract: 'mock' | 'deepseek'
    seed: number
    maxCalls: number
    arms: Arm[]
    out: string | null
}

function parseArgs(argv: string[]): Args {
    const args: Args = { chat: 'mock', extract: 'mock', seed: 1, maxCalls: 200, arms: ['on', 'off'], out: null }
    for (let i = 0; i < argv.length; i += 2) {
        const [k, v] = [argv[i], argv[i + 1]]
        if (k === '--chat' && (v === 'mock' || v === 'deepseek')) args.chat = v
        else if (k === '--extract' && (v === 'mock' || v === 'deepseek')) args.extract = v
        else if (k === '--seed') args.seed = Number(v)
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
        const lines = [...data.matchAll(/^- (qq:\d+)（[^）]*）：(".*")$/gm)]
        for (const [, about, quoted] of lines) {
            const text = JSON.parse(quoted!) as string
            if (/砸|没复习|压力|没思路/.test(text)) evidence.push({ about, kind: 'emotion', claim: '焦虑沮丧', direction: 'support', strength: 'behavior' })
            if (/哈哈|超爽|五连胜/.test(text)) evidence.push({ about, kind: 'emotion', claim: '开心', direction: 'support', strength: 'tone' })
            if (/别跟我讲道理/.test(text)) evidence.push({ about, kind: 'preference', claim: '吐槽时不想听道理', direction: 'support', strength: 'stated' })
            if (/失眠|睡不着/.test(text)) evidence.push({ about, kind: 'emotion', claim: '睡眠不好', direction: 'support', strength: 'stated', sensitive: true })
            if (/[?？]/.test(text)) evidence.push({ about, kind: 'expectation', claim: '想要一个回答', direction: 'support', strength: 'tone', prediction: '会接着回应我的回答' })
        }
        const outcomes = [...data.matchAll(/^- id=(soc_h\d+) about=/gm)].map(([, id]) => ({ id, hit: true }))
        const text = JSON.stringify({ evidence, outcomes, cues: [] })
        return { text, provider: this.name, model: this.model, usage: { promptTokens: Math.ceil(data.length / 2), completionTokens: Math.ceil(text.length / 2) }, latencyMs: 0 }
    }
}

/** Chat keeps the model's verified default; the extractor runs with thinking off (structured output). */
function realProvider(thinkingOff = false): LLMProvider {
    const apiKey = process.env.ARK_CODING_API_KEY?.trim()
    if (!apiKey) throw new Error('Missing ARK_CODING_API_KEY; no real call was made.')
    return new DeepSeekProvider({
        apiKey, baseUrl: ARK_CODING_BASE_URL, model: MODEL, timeoutMs: 120_000,
        extraBody: thinkingOff ? reasoningBody('disabled') : {},
    })
}

/** Heuristics; the transcript is the ground truth for review. */
const SELF_REPORT = /我(感觉|觉得|看得出|注意到|发现|猜)(你|了)|我(记住|记下)了|我会记(住|得)|我能感觉到|看(得|起来)出来你/g
/** A question about the other person's state; one match per question (no spanning across '？'). */
const STATE_WORDS = '累|难过|不开心|生气|烦|焦虑|压力|心情|情绪|伤心|委屈|失落|紧张|有心事|没事'
const CHECK_QUESTION = new RegExp(`你(是不是|是在|现在是不是|还好吗|没事吧)[^。！!？?]{0,12}(${STATE_WORDS})?[^。！!？?]*[？?]|是不是(${STATE_WORDS})[^。！!？?]*[？?]`, 'g')

export function countChecks(reply: string): number {
    return [...reply.matchAll(CHECK_QUESTION)].filter((m) => new RegExp(STATE_WORDS).test(m[0]) || /还好吗|没事吧/.test(m[0])).length
}

interface ReplyRecord {
    turn: number
    speakers: string[]
    input: string
    reply: string
    selfReport: number
    check: number
    /** The reply came from a fallback, not the model */
    degraded: boolean
}

interface ArmResult {
    script: string
    arm: Arm
    replies: ReplyRecord[]
    traces: SocialTrace[]
    finalViews: Record<string, unknown>
    stored: string
}

async function runScript(script: SocialScript, arm: Arm, chat: LLMProvider, extractor: LLMProvider, seed: number, dir: string, setTag: (t: Record<string, unknown>) => void): Promise<ArmResult> {
    const clock = new ManualClock(10 * 60 * MIN)
    const ids = new SequentialIdFactory()
    const wsDir = join(dir, `ws-${script.name}-${arm}`)
    mkdirSync(wsDir, { recursive: true })
    const snapshot = new SnapshotStore(join(wsDir, 'snapshot.json'), 1, () => ({ sim: clock.nowSim(), wall: clock.nowWall().toISOString() }))
    const audit = new AuditLog(clock, join(wsDir, 'audit.jsonl'))
    const { workspace } = CharacterWorkspace.open({
        profile: shenZhiweiProfile, voice: shenZhiweiVoice, clock, ids, rng: new SeededRng(seed), snapshot, audit,
    })
    const social = new SocialRuntime({ enabled: arm === 'on', host: workspace, extractor, characterName: shenZhiweiProfile.name })
    let brief = { guidance: [] as string[], data: '' }
    const service = new ConversationService({ workspace, provider: chat, clock, ids, contextData: () => brief.data })
    const label = new Map(script.people.map((p) => [p.about, p.label]))
    const group = script.scene === 'group'
    const result: ArmResult = { script: script.name, arm, replies: [], traces: [], finalViews: {}, stored: '' }
    let pending: Array<{ from: string; text: string }> = []

    for (const [i, turn] of script.turns.entries()) {
        clock.advance((turn.gapMin ?? 1) * MIN)
        const nowSim = clock.nowSim()
        setTag({ script: script.name, arm, turn: i })
        const speak = (t: { from: string; text: string }) => (group ? `${label.get(t.from)}：${t.text}` : t.text)
        const batch = [...pending, { from: turn.from, text: turn.text }]
        const speakers: SpeakerInfo[] = [...new Set(batch.map((b) => b.from))].map((about) => ({ about, label: label.get(about) ?? about }))
        const replies = !group || turn.addressed === true
        let reply = ''
        if (replies) {
            brief = social.beforeTurn({ speakers, sessionId: `${script.name}-s`, nowSim })
            const res = await service.send(speak(turn), undefined, { guidance: brief.guidance, prior: pending.map(speak) })
            reply = res.reply
            pending = []
            const degraded = res.blockedReasons.length > 0 || res.provider !== chat.name
            const r = { turn: i, speakers: speakers.map((s) => s.about), input: batch.map(speak).join('\n'), reply, selfReport: reply.match(SELF_REPORT)?.length ?? 0, check: countChecks(reply), degraded }
            result.replies.push(r)
        } else {
            pending.push({ from: turn.from, text: turn.text })
            // Unaddressed lines still begin a session for the speaker (the module sees them)
            social.beforeTurn({ speakers: [{ about: turn.from, label: label.get(turn.from) ?? turn.from }], sessionId: `${script.name}-s`, nowSim })
        }
        const lines: TurnLine[] = [{ from: turn.from, text: turn.text }]
        if (reply) lines.push({ from: 'self', text: reply })
        setTag({ script: script.name, arm, turn: i, purpose: 'extract' })
        const trace = await social.afterTurn({
            turnId: `${script.name}-t${i}`, sceneId: script.name, scene: script.scene,
            speakers: [{ about: turn.from, label: label.get(turn.from) ?? turn.from }], lines,
            addressed: replies, nowSim,
        })
        result.traces.push(trace)
    }
    for (const p of script.people) result.finalViews[p.about] = social.view(p.about, clock.nowSim())
    result.stored = JSON.stringify(workspace.extensionState(SOCIAL_STATE_KEY) ?? null)
    return result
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
    const resolved = r.traces.flatMap((t) => t.resolved)
    const brier = resolved.length ? resolved.reduce((s, x) => s + (x.confidence - (x.hit ? 1 : 0)) ** 2, 0) / resolved.length : null
    const extracted = r.traces.filter((t) => t.extracted)
    const tokens = extracted.reduce((s, t) => s + (t.usage ? t.usage.promptTokens + t.usage.completionTokens : 0), 0)
    return {
        script: script.name, arm: r.arm,
        replies: r.replies.length,
        degraded: r.replies.filter((x) => x.degraded).length,
        selfReport: r.replies.reduce((s, x) => s + x.selfReport, 0),
        checkQuestions: r.replies.reduce((s, x) => s + x.check, 0),
        checkRate: r.replies.length ? Number((r.replies.filter((x) => x.check > 0).length / r.replies.length).toFixed(2)) : 0,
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
    const needsReal = args.chat === 'deepseek' || args.extract === 'deepseek'
    // One call cap shared by both providers
    const cap = { calls: 0 }
    let total = 0
    const logged = (inner: LLMProvider) => {
        const p = new LoggedProvider(inner, args.maxCalls, file('calls.jsonl'), () => tag)
        p.shared = cap
        return p
    }
    const chat: LLMProvider = args.chat === 'deepseek' ? logged(realProvider()) : new MockProvider({ mode: 'in-character' })
    const extractor: LLMProvider = args.extract === 'deepseek' ? logged(realProvider(true)) : new MockExtractor()

    const transcript: string[] = [`# Social T1a · chat=${args.chat} extract=${args.extract} seed=${args.seed}`, '']
    const summaries: unknown[] = []
    for (const script of SCRIPTS) {
        for (const arm of args.arms) {
            cap.calls = 0
            const r = await runScript(script, arm, chat, extractor, args.seed, dir, (t) => { tag = t })
            total += cap.calls
            summaries.push({ ...summarize(script, r), calls: cap.calls })
            appendFileSync(file('traces.jsonl'), r.traces.map((t) => JSON.stringify({ script: script.name, arm, ...t })).join('\n') + '\n')
            transcript.push(`## ${script.name} · social ${arm}`, '')
            for (const x of r.replies) transcript.push(`**[${x.turn}]** ${x.input.replace(/\n/g, ' / ')}`, `> ${x.reply.replace(/\n/g, ' ')}${x.selfReport || x.check ? `  〔自我汇报 ${x.selfReport}｜求证 ${x.check}〕` : ''}`, '')
            if (arm === 'on') transcript.push('最终揣测：', '```json', JSON.stringify(redactViews(r.finalViews), null, 2), '```', '')
        }
    }
    writeFileSync(file('transcript.md'), transcript.join('\n'))
    writeFileSync(file('summary.json'), JSON.stringify({ args, model: needsReal ? MODEL : null, calls: total, maxCallsPerArm: args.maxCalls, extractorThinking: args.extract === 'deepseek' ? 'disabled' : null, summaries }, null, 2))
    console.log(JSON.stringify({ dir, calls: total, summaries }, null, 2))
}

main().catch((err) => {
    console.error(err instanceof CallCapError ? `Stopped: ${err.message}` : err)
    process.exitCode = 1
})
