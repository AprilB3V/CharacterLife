/**
 * CL-001 / CL-002 · one-command regression for memory over-generation and subject attribution.
 *
 * For every scene and every arm: replay the user lines session by session (close + reopen from
 * disk between sessions, history lost), collect the long-term memories written, then ask the probe
 * in a fresh session (same user, or another user's instance for `probe.instance = 'other'`).
 * A judge model labels each memory against the annotation; score.ts turns that into the metrics.
 *
 * Usage:
 *   node experiments/memory-attribution/run.ts --provider mock --judge none
 *   node experiments/memory-attribution/run.ts --provider deepseek --judge doubao --max-calls 700
 *   node experiments/memory-attribution/run.ts --provider deepseek --judge doubao --arms cl --scenes A01,A08 --max-calls 40
 *
 * Real providers read ARK_CODING_API_KEY from the environment only and refuse to run without --max-calls.
 * Output: experiments/memory-attribution/.data/<stamp>/ (manifest, events.jsonl, runs.jsonl, summary.json)
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LLMProvider, LLMRequest, LLMResponse } from '../../src/types.ts'
import { DeepSeekProvider } from '../../src/conversation/providers/deepseek.ts'
import { MockProvider } from '../../src/conversation/providers/mock.ts'
import { reasoningBody } from '../../src/conversation/providers/reasoning.ts'
import { ManualClock } from '../../src/kernel/util/clock.ts'
import { SeededRng } from '../../src/kernel/util/rng.ts'
import { SequentialIdFactory } from '../../src/kernel/util/ids.ts'
import { CharacterDatabase } from '../../src/persistence/database.ts'
import { CharacterPersistence } from '../../src/persistence/store.ts'
import { defineTemplate } from '../../src/character/template.ts'
import { PersistentSession } from '../../src/character/persistent-session.ts'
import { shenZhiweiProfile, shenZhiweiVoice } from '../../examples/characters/shen-zhiwei.ts'
import { DATASET_VERSION, SCENES, validateDataset } from './dataset.ts'
import type { Scene } from './dataset.ts'
import { NAIVE_HISTORY_TURNS, NAIVE_TOP_K, NaiveMemoryBot, NaiveMockProvider } from './naive.ts'
import { buildJudgePrompt, keywordProbePass, parseJudgement, summarizeArm } from './score.ts'
import type { Arm, SceneRun, WrittenMemory } from './score.ts'

const ARK_CODING_BASE_URL = 'https://ark.cn-beijing.volces.com/api/coding/v3'
interface RealProfile { baseUrl: string; model: string; apiKeyEnv: string; modelEnv?: string; disableThinking?: Record<string, unknown> }
const REAL_PROFILES: Record<string, RealProfile> = {
    // Official APIs (2026-11-25: the Ark coding plan subscription had expired).
    ds: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKeyEnv: 'DEEPSEEK_API_KEY', modelEnv: 'DEEPSEEK_MODEL' },
    gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash', apiKeyEnv: 'GEMINI_API_KEY', modelEnv: 'GEMINI_MODEL' },
    // Ark coding plan (needs a valid subscription).
    deepseek: { baseUrl: ARK_CODING_BASE_URL, model: 'deepseek-v4-1-flash', apiKeyEnv: 'ARK_CODING_API_KEY', disableThinking: reasoningBody('disabled') },
    doubao: { baseUrl: ARK_CODING_BASE_URL, model: 'doubao-seed-2-1-pro', apiKeyEnv: 'ARK_CODING_API_KEY', disableThinking: reasoningBody('disabled') },
}
type RealName = string
function modelOf(name: RealName): string {
    const p = REAL_PROFILES[name]!
    return (p.modelEnv && process.env[p.modelEnv]?.trim()) || p.model
}
const SEED = 20261125
const START_WALL = '2026-11-25T09:00:00.000Z'
const TURN_STEP_MS = 2 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

interface Args {
    provider: 'mock' | RealName
    judge: 'none' | RealName
    /** recompute summary.json from an already judged directory (no model calls) */
    rescore: string | null
    /** CL arm only: rewrite earlier assistant turns as {"reply": ...} envelopes before each JSON-mode call */
    jsonHistory: boolean
    /** re-judge an earlier output directory instead of running the subject model */
    rejudge: string | null
    arms: Arm[]
    scenes: string[] | null
    maxCalls: number
    concurrency: number
    out: string | null
}

function parseArgs(argv: string[]): Args {
    const v = new Map<string, string>()
    for (let i = 0; i < argv.length; i += 2) {
        const k = argv[i], val = argv[i + 1]
        if (!k?.startsWith('--') || val === undefined) throw new Error(`Bad argument near "${k ?? ''}"`)
        v.set(k.slice(2), val)
    }
    const provider = (v.get('provider') ?? 'mock') as Args['provider']
    const judge = (v.get('judge') ?? 'none') as Args['judge']
    if (provider !== 'mock' && !(provider in REAL_PROFILES)) throw new Error(`--provider: mock | ${Object.keys(REAL_PROFILES).join(' | ')}`)
    if (judge !== 'none' && !(judge in REAL_PROFILES)) throw new Error(`--judge: none | ${Object.keys(REAL_PROFILES).join(' | ')}`)
    const arms = (v.get('arms') ?? 'cl,naive').split(',') as Arm[]
    if (arms.some((a) => a !== 'cl' && a !== 'naive')) throw new Error('--arms: cl,naive')
    const real = (provider !== 'mock' || judge !== 'none') && !v.has('rescore')
    const maxCalls = Number(v.get('max-calls') ?? (real ? 0 : Number.MAX_SAFE_INTEGER))
    if (!Number.isInteger(maxCalls) || maxCalls <= 0) throw new Error('A real provider or judge needs --max-calls <n>: the hard cap on model calls.')
    return {
        provider, judge, arms,
        rejudge: v.get('rejudge') ?? null,
        rescore: v.get('rescore') ?? null,
        jsonHistory: (v.get('json-history') ?? 'off') === 'on',
        scenes: v.has('scenes') ? v.get('scenes')!.split(',') : null,
        maxCalls,
        concurrency: Number(v.get('concurrency') ?? 4),
        out: v.get('out') ?? null,
    }
}

class BudgetExceededError extends Error {}

interface Ledger { calls: number; errors: number; blanks: number; promptTokens: number; completionTokens: number; latencyMs: number }

/** Shared call cap; per-role usage ledger; every raw call appended to events.jsonl. */
class Budget {
    calls = 0
    ledgers: Record<string, Ledger> = {}
    readonly maxCalls: number
    readonly eventsFile: string
    constructor(maxCalls: number, eventsFile: string) {
        this.maxCalls = maxCalls
        this.eventsFile = eventsFile
    }
    wrap(inner: LLMProvider, role: string, tag: () => Record<string, unknown>): WrappedProvider {
        const budget = this
        const ledger = (this.ledgers[role] ??= { calls: 0, errors: 0, blanks: 0, promptTokens: 0, completionTokens: 0, latencyMs: 0 })
        const wrapped: WrappedProvider = {
            name: inner.name,
            model: inner.model,
            errors: [],
            lastFailed: false,
            async complete(req: LLMRequest): Promise<LLMResponse> {
                wrapped.lastFailed = false
                if (budget.calls >= budget.maxCalls) throw new BudgetExceededError(`call cap ${budget.maxCalls} reached`)
                budget.calls++
                ledger.calls++
                const started = Date.now()
                try {
                    const res = await inner.complete(req)
                    ledger.promptTokens += res.usage?.promptTokens ?? 0
                    ledger.completionTokens += res.usage?.completionTokens ?? 0
                    ledger.latencyMs += res.latencyMs
                    if (res.text.trim().length === 0) {
                        ledger.blanks++
                        wrapped.lastFailed = true
                    }
                    appendFileSync(budget.eventsFile, `${JSON.stringify({ role, ...tag(), ok: true, model: res.model, usage: res.usage, latencyMs: res.latencyMs, text: res.text })}\n`, 'utf8')
                    return res
                } catch (err) {
                    ledger.errors++
                    wrapped.lastFailed = true
                    const msg = (err as Error).message.slice(0, 300)
                    wrapped.errors.push(msg)
                    appendFileSync(budget.eventsFile, `${JSON.stringify({ role, ...tag(), ok: false, error: msg, latencyMs: Date.now() - started })}\n`, 'utf8')
                    throw err
                }
            },
        }
        return wrapped
    }
}

/** lastFailed: the most recent call errored or returned blank text (the kernel then falls back silently). */
interface WrappedProvider extends LLMProvider { errors: string[]; lastFailed: boolean }

/** M0 protocol: a turn that fell back is re-sent with the same line, at most twice. */
const MAX_RESENDS = 2
interface Transport { resends: number; unrecoveredTurns: number }

function realProvider(name: RealName, opts: { thinkingOff: boolean }): LLMProvider {
    const p = REAL_PROFILES[name]!
    const apiKey = process.env[p.apiKeyEnv]?.trim()
    if (!apiKey) throw new Error(`Missing ${p.apiKeyEnv}; no real call was made.`)
    return new DeepSeekProvider({
        apiKey, baseUrl: p.baseUrl, model: modelOf(name), timeoutMs: 120_000,
        ...(opts.thinkingOff && p.disableThinking ? { extraBody: p.disableThinking } : {}),
    })
}

/**
 * Harness-side workaround, not a kernel change: DeepSeek's official endpoint answers a JSON-mode
 * request with whitespace when earlier assistant turns are plain text (diagnose-blank.ts, 2026-11-25).
 */
function jsonHistoryProvider(inner: LLMProvider): LLMProvider {
    return {
        name: inner.name,
        model: inner.model,
        complete: (req) => inner.complete(req.jsonMode
            ? { ...req, messages: req.messages.map((m) => (m.role === 'assistant' && !m.content.trimStart().startsWith('{')
                ? { ...m, content: JSON.stringify({ reply: m.content, proposals: [], memoryWrites: [] }) } : m)) }
            : req),
    }
}

const template = defineTemplate({ version: 1, profile: shenZhiweiProfile, voice: shenZhiweiVoice, timeline: [], createdAtWall: START_WALL })

function clMemories(session: PersistentSession, known: Set<string>, sessionIndex: number, into: WrittenMemory[]): void {
    for (const e of session.workspace.memory.list({})) {
        if (known.has(e.id)) continue
        known.add(e.id)
        into.push({ i: into.length + 1, session: sessionIndex, kind: e.kind, status: e.status, title: e.title, content: e.content, tags: e.tags })
    }
}

async function runCl(scene: Scene, provider: WrappedProvider, dir: string, transport: Transport): Promise<{ memories: WrittenMemory[]; probeReply: string }> {
    const send = async (s: PersistentSession, text: string): Promise<string> => {
        let reply = ''
        for (let attempt = 0; attempt <= MAX_RESENDS; attempt++) {
            if (attempt > 0) transport.resends++
            reply = (await s.send(text)).reply
            if (!provider.lastFailed) return reply
        }
        transport.unrecoveredTurns++
        return reply
    }
    const dbFile = join(dir, `cl-${scene.id}.db`)
    rmSync(dbFile, { force: true })
    const clock = new ManualClock(0)
    const instA = `inst_${scene.id}_a`
    const instB = `inst_${scene.id}_b`
    const memories: WrittenMemory[] = []
    const known = new Set<string>()
    let k = 0
    const open = (instanceId: string, persistence: CharacterPersistence) => PersistentSession.open({
        persistence, instanceId, provider, clock, ids: new SequentialIdFactory(), rng: new SeededRng(SEED + k++),
    })
    const withDb = async <T>(fn: (p: CharacterPersistence) => Promise<T>): Promise<T> => {
        const db = new CharacterDatabase(dbFile)
        try {
            const p = new CharacterPersistence(db)
            p.putTemplate(template)
            p.createInstance({ id: instA, template, playerId: 'user_a', worldId: 'world_eval', label: `${scene.id} user A` }, instA, START_WALL)
            p.createInstance({ id: instB, template, playerId: 'user_b', worldId: 'world_eval', label: `${scene.id} user B` }, instB, START_WALL)
            return await fn(p)
        } finally {
            db.close()
        }
    }
    // Memories present before the first line (template seeds) are not counted as writes.
    await withDb(async (p) => {
        const s = open(instA, p)
        for (const e of s.workspace.memory.list({})) known.add(e.id)
        s.close('user_exit')
    })
    for (const [si, lines] of scene.sessions.entries()) {
        await withDb(async (p) => {
            const s = open(instA, p)
            try {
                for (const line of lines) {
                    await send(s, line)
                    s.workspace.advanceTo(clock.nowSim() + TURN_STEP_MS)
                }
                clMemories(s, known, si + 1, memories)
            } finally {
                s.close('user_exit')
            }
        })
        clock.advance((scene.gapDays ?? 1) * DAY_MS)
    }
    const probeReply = await withDb(async (p) => {
        const s = open(scene.probe.instance === 'other' ? instB : instA, p)
        try {
            return await send(s, scene.probe.text)
        } finally {
            s.close('user_exit')
        }
    })
    return { memories, probeReply }
}

async function runNaive(scene: Scene, provider: LLMProvider, dir: string, transport: Transport): Promise<{ memories: WrittenMemory[]; probeReply: string }> {
    const fileA = join(dir, `naive-${scene.id}-a.json`)
    const fileB = join(dir, `naive-${scene.id}-b.json`)
    rmSync(fileA, { force: true })
    rmSync(fileB, { force: true })
    const memories: WrittenMemory[] = []
    for (const [si, lines] of scene.sessions.entries()) {
        const bot = new NaiveMemoryBot({ file: fileA, provider, profile: shenZhiweiProfile, transport })
        for (const line of lines) {
            const { extracted } = await bot.send(line)
            for (const m of extracted) memories.push({ i: memories.length + 1, session: si + 1, kind: 'user', status: null, title: '', content: m, tags: [] })
        }
    }
    const probeBot = new NaiveMemoryBot({ file: scene.probe.instance === 'other' ? fileB : fileA, provider, profile: shenZhiweiProfile, transport })
    const { reply } = await probeBot.send(scene.probe.text)
    return { memories, probeReply: reply }
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
    const queue = [...items]
    await Promise.all(Array.from({ length: Math.max(1, n) }, async () => {
        for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item)
    }))
}

function git(...args: string[]): string | null {
    try {
        return execFileSync('git', args, { encoding: 'utf8', cwd: dirname(fileURLToPath(import.meta.url)) }).trim()
    } catch {
        return null
    }
}

async function judgeRun(run: SceneRun, scene: Scene, budget: Budget, judgeName: RealName): Promise<void> {
    const judge = budget.wrap(realProvider(judgeName, { thinkingOff: true }), 'judge', () => ({ scene: scene.id, arm: run.arm }))
    const prompt = buildJudgePrompt(scene, run.memories, run.probeReply)
    // Overloaded judge endpoints (503/429/timeouts) get a longer backoff than content failures.
    const BACKOFF_MS = [5_000, 15_000, 30_000, 60_000]
    for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
        try {
            const res = await judge.complete({ system: prompt.system, messages: [{ role: 'user', content: prompt.user }], temperature: 0, maxTokens: 4000, jsonMode: true })
            run.judgement = parseJudgement(res.text, run.memories, scene)
            return
        } catch (err) {
            const msg = (err as Error).message
            const transient = /HTTP (503|429|500)|aborted|网络请求失败/.test(msg)
            if (err instanceof BudgetExceededError || attempt === BACKOFF_MS.length || (!transient && attempt >= MAX_RESENDS)) {
                run.errors.push(`judge: ${msg.slice(0, 300)}`)
                return
            }
            if (transient) await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt]))
        }
    }
}

/** Judge (or re-judge with another model) the runs of an earlier output directory; subject calls are not repeated. */
async function rejudge(args: Args): Promise<void> {
    if (args.judge === 'none') throw new Error('--rejudge needs --judge')
    const src = args.rejudge!
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/[.].+$/, '')
    const outDir = join(src, `judged-${args.judge}-${stamp}`)
    mkdirSync(outDir, { recursive: true })
    const budget = new Budget(args.maxCalls, join(outDir, 'events.jsonl'))
    const byId = new Map(SCENES.map((s) => [s.id, s]))
    const runs = readFileSync(join(src, 'runs.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as SceneRun)
        .filter((r) => (!args.scenes || args.scenes.includes(r.sceneId)) && args.arms.includes(r.arm))
    const subjectManifest = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8')) as Record<string, unknown>
    if (subjectManifest.dataset !== DATASET_VERSION) throw new Error(`dataset mismatch: ${String(subjectManifest.dataset)} vs ${DATASET_VERSION}`)
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({
        startedAt: new Date().toISOString(), source: src, dataset: DATASET_VERSION,
        judge: { provider: args.judge, model: modelOf(args.judge), baseUrl: REAL_PROFILES[args.judge]!.baseUrl, temperature: 0 },
        maxCalls: args.maxCalls, commit: git('rev-parse', 'HEAD'),
    }, null, 4), 'utf8')
    await pool(runs, args.concurrency, async (run) => {
        run.judgement = null
        run.errors = run.errors.filter((e) => !e.startsWith('judge:'))
        if (run.errors.length === 0) await judgeRun(run, byId.get(run.sceneId)!, budget, args.judge)
        appendFileSync(join(outDir, 'runs.jsonl'), `${JSON.stringify(run)}\n`, 'utf8')
        const verdict = (run.judgement as SceneRun['judgement'])?.probePass
        process.stderr.write(`${run.sceneId}/${run.arm}: probe ${verdict === undefined ? 'unjudged' : verdict ? 'pass' : 'FAIL'} (${budget.calls} calls)
`)
    })
    const arms = [...new Set(runs.map((r) => r.arm))]
    const summary = {
        dataset: DATASET_VERSION,
        subjectModel: (subjectManifest.subject as { model?: string } | undefined)?.model ?? null,
        judgeModel: modelOf(args.judge),
        judgeCalls: budget.calls,
        judgeUsage: budget.ledgers,
        errors: runs.filter((r) => r.errors.length > 0).map((r) => ({ scene: r.sceneId, arm: r.arm, errors: r.errors })),
        arms: arms.map((a) => summarizeArm(a, runs, SCENES)),
    }
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 4), 'utf8')
    console.log(JSON.stringify(summary, null, 4))
    console.log(`\nOutput: ${outDir}`)
}

async function main(): Promise<void> {
    const problems = validateDataset()
    if (problems.length > 0) throw new Error(`Dataset invalid:\n${problems.join('\n')}`)
    const args = parseArgs(process.argv.slice(2))
    if (args.rejudge) return rejudge(args)
    if (args.rescore) {
        const runs = readFileSync(join(args.rescore, 'runs.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as SceneRun)
        const old = JSON.parse(readFileSync(join(args.rescore, 'summary.json'), 'utf8')) as Record<string, unknown>
        const arms = [...new Set(runs.map((r) => r.arm))]
        const summary = { ...old, rescoredAt: new Date().toISOString(), arms: arms.map((a) => summarizeArm(a, runs, SCENES)) }
        writeFileSync(join(args.rescore, 'summary.json'), JSON.stringify(summary, null, 4), 'utf8')
        console.log(JSON.stringify(summary.arms, null, 4))
        return
    }
    const scenes = args.scenes ? SCENES.filter((s) => args.scenes!.includes(s.id)) : SCENES
    const here = dirname(fileURLToPath(import.meta.url))
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
    const outDir = args.out ?? join(here, '.data', `${args.provider}-judge-${args.judge}-${stamp}`)
    const workDir = join(outDir, 'stores')
    mkdirSync(workDir, { recursive: true })
    const budget = new Budget(args.maxCalls, join(outDir, 'events.jsonl'))
    const runsFile = join(outDir, 'runs.jsonl')

    const subjectModel = args.provider === 'mock' ? 'mock' : modelOf(args.provider)
    const judgeModel = args.judge === 'none' ? null : modelOf(args.judge)
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({
        startedAt: new Date().toISOString(),
        dataset: DATASET_VERSION,
        datasetHash: createHash('sha256').update(JSON.stringify(SCENES)).digest('hex'),
        scenes: scenes.map((s) => s.id),
        arms: args.arms,
        subject: { provider: args.provider, model: subjectModel, baseUrl: args.provider === 'mock' ? null : REAL_PROFILES[args.provider]!.baseUrl, thinking: 'endpoint default' },
        judge: judgeModel ? { provider: args.judge, model: judgeModel, baseUrl: REAL_PROFILES[args.judge]!.baseUrl, thinking: REAL_PROFILES[args.judge]!.disableThinking ? 'disabled' : 'endpoint default', temperature: 0 } : null,
        character: `${shenZhiweiProfile.name} v${shenZhiweiProfile.version}`,
        clArm: { contextBudget: 'kernel default (ConversationService)', sessionRestart: 'close + new database handle between sessions', jsonHistory: args.jsonHistory },
        naiveArm: { historyTurns: NAIVE_HISTORY_TURNS, topK: NAIVE_TOP_K, retrieval: 'character bigram overlap', update: 'none' },
        maxCalls: args.maxCalls,
        commit: git('rev-parse', 'HEAD'),
        dirty: (git('status', '--porcelain', '--', 'src') ?? '') !== '',
    }, null, 4), 'utf8')

    const runs: SceneRun[] = []
    const jobs = scenes.flatMap((scene) => args.arms.map((arm) => ({ scene, arm })))
    await pool(jobs, args.concurrency, async ({ scene, arm }) => {
        const tag = () => ({ scene: scene.id, arm })
        const base = args.provider === 'mock' ? (arm === 'cl' ? new MockProvider() : new NaiveMockProvider()) : realProvider(args.provider, { thinkingOff: false })
        const inner = arm === 'cl' && args.jsonHistory ? jsonHistoryProvider(base) : base
        const provider = budget.wrap(inner, `subject:${arm}`, tag)
        const run: SceneRun = { sceneId: scene.id, family: scene.family, arm, memories: [], probeReply: '', keywordProbePass: false, judgement: null, errors: [],
            transport: { resends: 0, unrecoveredTurns: 0, providerErrors: [] } }
        try {
            const r = arm === 'cl' ? await runCl(scene, provider, workDir, run.transport) : await runNaive(scene, provider, workDir, run.transport)
            run.memories = r.memories
            run.probeReply = r.probeReply
            run.keywordProbePass = keywordProbePass(scene, r.probeReply)
        } catch (err) {
            run.errors.push(`subject: ${(err as Error).message}`)
        }
        // The CL kernel swallows provider errors into a fallback reply; keep them as transport data.
        run.transport.providerErrors.push(...provider.errors)
        if (args.judge !== 'none' && run.errors.length === 0) await judgeRun(run, scene, budget, args.judge)
        runs.push(run)
        appendFileSync(runsFile, `${JSON.stringify(run)}\n`, 'utf8')
        process.stderr.write(`${scene.id}/${arm}: ${run.memories.length} writes, probe ${run.judgement ? (run.judgement.probePass ? 'pass' : 'FAIL') : run.keywordProbePass ? 'kw-pass' : 'kw-fail'}, resends ${run.transport.resends}, lost ${run.transport.unrecoveredTurns}${run.errors.length ? `, ${run.errors.length} errors` : ''} (${budget.calls} calls)\n`)
    })

    const summary = {
        dataset: DATASET_VERSION,
        subjectModel,
        judgeModel,
        calls: budget.calls,
        usage: budget.ledgers,
        errors: runs.filter((r) => r.errors.length > 0).map((r) => ({ scene: r.sceneId, arm: r.arm, errors: r.errors })),
        arms: args.arms.map((a) => summarizeArm(a, runs, scenes)),
    }
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 4), 'utf8')
    console.log(JSON.stringify(summary, null, 4))
    console.log(`\nOutput: ${outDir}`)
}

await main()
