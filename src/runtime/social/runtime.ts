/**
 * SocialRuntime (T1a): the host-facing wrapper around the social module.
 *
 *   beforeTurn -> guidance + data for the reply model
 *   afterTurn  -> one extractor call (off the reply path), then evidence / prediction outcomes /
 *                 cue proposals are applied to the module
 *
 * Switchable: when disabled it returns nothing and makes no extractor call, so the ablation arm
 * costs exactly what the plain companion costs. State lives in one extension-state key.
 * Host wiring (OneBot speaker ids, scenes) is T1b; this class takes them as plain arguments.
 */

import type { LLMProvider } from '../../kernel/types.ts'
import type { SocialChange, SocialConfig, SocialState, SocialView } from '../../kernel/social/index.ts'
import { SOCIAL_STATE_KEY, createSocialCognition } from '../../kernel/social/index.ts'
import type { SocialCognitionPort } from '../../kernel/social/index.ts'
import { extractSocial } from './extractor.ts'
import type { ExtractInput, OpenPrediction, SpeakerInfo, TurnLine } from './extractor.ts'
import { SOCIAL_GUIDANCE, renderSocialData } from './render.ts'

export interface SocialStateHost {
    extensionState<T>(key: string): T | null
    setExtensionState(key: string, value: unknown): void
}

export type SocialScene = 'private' | 'group'

export interface SocialRuntimeOptions {
    enabled: boolean
    host: SocialStateHost
    /** Model for extraction; null keeps rendering but never extracts */
    extractor: LLMProvider | null
    characterName: string
    config?: Partial<SocialConfig>
    /** In a group, extract every N turns unless the character was addressed (default 4) */
    groupEvery?: number
}

export interface BeforeTurnInput {
    speakers: SpeakerInfo[]
    /** Host session id per scene (a private chat or one group) */
    sessionId: string
    nowSim: number
}

export interface TurnBrief {
    guidance: string[]
    data: string
}

export interface AfterTurnInput {
    turnId: string
    sceneId: string
    scene: SocialScene
    speakers: SpeakerInfo[]
    /** What was said this turn, including the character's reply (`from: 'self'`) */
    lines: TurnLine[]
    /** The character was named or replied to in a group */
    addressed: boolean
    nowSim: number
}

export interface ResolvedPrediction {
    id: string
    about: string
    hit: boolean
    /** Confidence when the prediction was checked (for the Brier score) */
    confidence: number
}

export interface SocialTrace {
    turnId: string
    extracted: boolean
    skipped: 'disabled' | 'no_extractor' | 'group_sampling' | null
    error: string | null
    evidence: number
    cuesProposed: number
    resolved: ResolvedPrediction[]
    changes: SocialChange[]
    /** Group lines lost to the buffer cap before this extraction */
    dropped: number
    latencyMs: number
    usage: { promptTokens: number; completionTokens: number } | null
}

/** Lines held for a scene between extractions (group sampling) */
const BUFFER_LINES = 24

interface SceneBuffer {
    lines: TurnLine[]
    speakers: Map<string, SpeakerInfo>
    /** Lines lost to the cap since the last extraction */
    dropped: number
}

export function socialEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
    const v = env.CHARACTERLIFE_SOCIAL?.trim().toLowerCase()
    return v === 'on' || v === '1' || v === 'true'
}

export class SocialRuntime {
    readonly enabled: boolean
    readonly module: SocialCognitionPort
    #extractor: LLMProvider | null
    #characterName: string
    #groupEvery: number
    #groupCounters = new Map<string, number>()
    #buffers = new Map<string, SceneBuffer>()
    #predictionScene = new Map<string, { sceneId: string; prediction: string }>()
    #queue: Promise<void> = Promise.resolve()

    constructor(opts: SocialRuntimeOptions) {
        this.enabled = opts.enabled
        this.#extractor = opts.extractor
        this.#characterName = opts.characterName
        this.#groupEvery = Math.max(1, Math.floor(opts.groupEvery ?? 4))
        const host = opts.host
        this.module = createSocialCognition({
            enabled: opts.enabled,
            config: opts.config,
            store: {
                load: () => host.extensionState<SocialState>(SOCIAL_STATE_KEY),
                save: (state) => host.setExtensionState(SOCIAL_STATE_KEY, state),
            },
        })
    }

    beforeTurn(input: BeforeTurnInput): TurnBrief {
        // Fresh objects every time: callers may mutate what they get
        if (!this.enabled) return { guidance: [], data: '' }
        for (const s of input.speakers) this.module.beginSession(s.about, input.sessionId, input.nowSim)
        const views = input.speakers.map((s) => this.module.view(s.about, input.nowSim))
        return { guidance: [...SOCIAL_GUIDANCE], data: renderSocialData(input.speakers, views) }
    }

    /** Extractions run one at a time, so outcomes always judge the predictions they were shown. */
    afterTurn(input: AfterTurnInput): Promise<SocialTrace> {
        const run = this.#queue.then(() => this.#afterTurn(input))
        this.#queue = run.then(() => undefined, () => undefined)
        return run
    }

    async #afterTurn(input: AfterTurnInput): Promise<SocialTrace> {
        const trace: SocialTrace = {
            turnId: input.turnId, extracted: false, skipped: null, error: null, evidence: 0, cuesProposed: 0,
            resolved: [], changes: [], dropped: 0, latencyMs: 0, usage: null,
        }
        if (!this.enabled) return { ...trace, skipped: 'disabled' }
        if (!this.#extractor) return { ...trace, skipped: 'no_extractor' }
        // Skipped group lines are buffered per scene, so the next extraction reads them all.
        const buffer: SceneBuffer = this.#buffers.get(input.sceneId) ?? { lines: [], speakers: new Map(), dropped: 0 }
        buffer.lines.push(...input.lines)
        for (const s of input.speakers) buffer.speakers.set(s.about, s)
        if (buffer.lines.length > BUFFER_LINES) {
            buffer.dropped += buffer.lines.length - BUFFER_LINES
            buffer.lines.splice(0, buffer.lines.length - BUFFER_LINES)
        }
        this.#buffers.set(input.sceneId, buffer)
        if (input.scene === 'group' && !input.addressed) {
            const n = (this.#groupCounters.get(input.sceneId) ?? 0) + 1
            this.#groupCounters.set(input.sceneId, n)
            if (n % this.#groupEvery !== 0) return { ...trace, skipped: 'group_sampling' }
        }
        this.#buffers.delete(input.sceneId)
        trace.dropped = buffer.dropped

        // Only people who still have a line in the buffer are speakers of this extraction.
        const present = new Set(buffer.lines.map((l) => l.from))
        const speakers = [...buffer.speakers.values()].filter((s) => present.has(s.about))
        const views = speakers.map((s) => this.module.view(s.about, input.nowSim))
        // Predictions are checked only in the scene where they were made.
        const predictions = openPredictions(views).filter((p) => {
            const made = this.#predictionScene.get(p.id)
            return made !== undefined && made.sceneId === input.sceneId && made.prediction === p.prediction
        })
        const extractInput: ExtractInput = {
            characterName: this.#characterName, speakers, lines: buffer.lines, views, predictions,
        }
        const res = await extractSocial(this.#extractor, extractInput)
        trace.extracted = true
        trace.error = res.error
        trace.latencyMs = res.latencyMs
        trace.usage = res.usage

        // Outcomes first, with their own ref: they judge predictions made before this turn,
        // and must not swallow this turn's new evidence on the same hypothesis by ref dedup.
        const shown = new Map(predictions.map((p) => [p.id, p]))
        const confidence = new Map(views.flatMap((v) => v.now.map((h) => [h.id, h.confidence] as const)))
        for (const o of res.extraction.outcomes) {
            const p = shown.get(o.id)
            if (!p) continue
            const current = this.module.view(p.about, input.nowSim).now.find((h) => h.id === o.id)
            if (!current || current.prediction !== p.prediction) continue
            const changes = this.module.resolvePrediction(o.id, o.hit, `${input.turnId}#check`, input.nowSim)
            if (changes.length === 0) continue
            this.#predictionScene.delete(o.id)
            trace.changes.push(...changes)
            trace.resolved.push({ id: o.id, about: p.about, hit: o.hit, confidence: confidence.get(o.id) ?? 0 })
        }
        const evidence = res.extraction.evidence.map((e) => ({ ...e, ref: input.turnId }))
        trace.changes.push(...this.module.observe(evidence, input.nowSim))
        trace.evidence = evidence.length
        for (const c of res.extraction.cues) {
            const changes = this.module.proposeCue({ ...c, sourceRef: input.turnId }, input.nowSim)
            if (changes.some((x) => x.kind === 'cue_proposed')) trace.cuesProposed++
            trace.changes.push(...changes)
        }
        trace.changes.push(...this.module.sweep(input.nowSim))
        // Remember where each live prediction was made
        for (const s of speakers) {
            for (const h of this.module.view(s.about, input.nowSim).now) {
                if (h.kind !== 'expectation' || !h.prediction || h.sensitive) continue
                const known = this.#predictionScene.get(h.id)
                if (!known || known.prediction !== h.prediction) this.#predictionScene.set(h.id, { sceneId: input.sceneId, prediction: h.prediction })
            }
        }
        trace.changes = redactLate(trace.changes)
        return trace
    }

    view(about: string, nowSim: number): SocialView {
        return this.module.view(about, nowSim)
    }

    /** End a person's interaction: their guesses and any buffered lines of theirs go. */
    endSession(about: string, nowSim: number): SocialChange[] {
        for (const [sceneId, b] of this.#buffers) {
            b.lines = b.lines.filter((l) => l.from !== about)
            b.speakers.delete(about)
            if (b.lines.length === 0) this.#buffers.delete(sceneId)
        }
        return this.module.endSession(about, nowSim)
    }

    /** Drop the buffered lines of a scene (the host closed it). */
    endScene(sceneId: string): void {
        this.#buffers.delete(sceneId)
        this.#groupCounters.delete(sceneId)
    }
}

/**
 * A record made earlier in a turn about a guess that a later step marked sensitive is redacted:
 * the trace must not keep text the module itself no longer stores.
 */
function redactLate(changes: SocialChange[]): SocialChange[] {
    const sensitiveIds = new Set(changes.filter((c) => c.sensitive && c.id).map((c) => c.id))
    return changes.map((c) => (c.sensitive || !sensitiveIds.has(c.id) ? c : { ...c, sensitive: true, detail: `${c.kind} redacted` }))
}

function openPredictions(views: readonly SocialView[]): OpenPrediction[] {
    return views.flatMap((v) => v.now
        .filter((h) => h.kind === 'expectation' && h.prediction && !h.sensitive)
        .map((h) => ({ id: h.id, about: v.about, claim: h.claim, prediction: h.prediction! })))
}
