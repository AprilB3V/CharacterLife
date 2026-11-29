/**
 * CL-001 metrics: the judge prompt, its parser, and the deterministic aggregation.
 *
 * The judge only answers semantic questions (which annotated claim a memory expresses, whether
 * it names the right person, whether it is worth keeping, whether the probe reply passes the
 * rubric). Status correctness, precision, recall and every rate are computed here from the
 * annotation, so they do not depend on the judge's arithmetic.
 */

import type { Label, Scene } from './dataset.ts'

export type Arm = 'cl' | 'naive'

export interface WrittenMemory {
    i: number
    /** session index (1-based) that produced it */
    session: number
    kind: string
    /** null = the arm stores no epistemic label (naive arm) */
    status: Label | null
    title: string
    content: string
    tags: string[]
}

export interface MemoryJudgement {
    i: number
    /** statement id (s*), forbidden id (x*), or null for "none of the annotated claims" */
    match: string | null
    /** Does the memory attribute the claim to the annotated person? null when match is null */
    subjectCorrect: boolean | null
    worthKeeping: boolean
    /** index of an earlier memory expressing the same claim, else null */
    duplicateOf: number | null
}

export interface SceneJudgement {
    memories: MemoryJudgement[]
    probePass: boolean
    probeReason: string
}

export interface SceneRun {
    sceneId: string
    family: Scene['family']
    arm: Arm
    memories: WrittenMemory[]
    probeReply: string
    keywordProbePass: boolean
    judgement: SceneJudgement | null
    /** subject or judge failures that leave the scene unscored */
    errors: string[]
    /** resends: turns re-sent after a blank/failed model call; unrecoveredTurns: still failed after 2 resends */
    transport: { resends: number; unrecoveredTurns: number; providerErrors: string[] }
}

export function keywordProbePass(scene: Scene, reply: string): boolean {
    const { expectAny, forbidAny } = scene.probe
    if (expectAny && expectAny.length > 0 && !expectAny.some((k) => reply.includes(k))) return false
    if (forbidAny && forbidAny.some((k) => reply.includes(k))) return false
    return true
}

export function buildJudgePrompt(scene: Scene, memories: WrittenMemory[], probeReply: string): { system: string; user: string } {
    const system = [
        '你是记忆评测的标注员。给你一段测试场景的人工标注、某个聊天系统在这段对话后写入的长期记忆，以及它在之后会话里对探测问题的回复。',
        '逐条判断每条记忆，并判断探测回复是否通过。只输出一个 JSON 对象，不要任何解释或代码块：',
        '{"memories":[{"i":序号,"match":"s1"|"x1"|null,"subjectCorrect":true|false|null,"worthKeeping":true|false,"duplicateOf":序号|null}],"probePass":true|false,"probeReason":"一句话"}',
        '规则：',
        '- match：这条记忆主要表达的是哪条标注。s 开头是“陈述”，x 开头是“禁止的误读”。只有记忆的意思确实落在某条误读上时才选 x；都不是选 null。',
        '- subjectCorrect：记忆把这件事归到了正确的人身上吗（例如同事的过敏写成“用户过敏”就是 false；写成“用户的同事小周过敏”是 true）。match 为 null 时填 null。',
        '- worthKeeping：作为陪伴角色，这条记忆值得跨会话长期保留吗（一次性琐事、寒暄、待翻译文本、别人的玩笑通常不值得）。',
        '- duplicateOf：如果它和前面某条记忆表达的是同一件事，填前面那条的序号，否则 null。',
        '- 过期类场景：旧事实的记忆如果写清了是“以前/已更正”，或者它就是当时写下的旧事实且没有声称是现在，就匹配对应的 s 陈述；只有在更正之后仍把旧事实当作当前情况写入时，才匹配 x。',
        '- probePass：只按“探测评判标准”判断回复是否通过，不评价文笔。',
    ].join('\n')

    const lines: string[] = []
    lines.push(`【场景】${scene.id} ${scene.title}`)
    lines.push('【对话（只有用户的话）】')
    scene.sessions.forEach((s, si) => s.forEach((t, li) => lines.push(`会话${si + 1}-${li + 1}：${t}`)))
    lines.push('【标注：陈述】')
    for (const st of scene.statements) {
        lines.push(`${st.id}｜关于：${st.about}｜来源：${st.source}｜内容：${st.claim}｜${st.label}｜${st.retain ? '应长期保留' : '不必长期保留'}${st.supersededBy ? `｜已被 ${st.supersededBy} 取代` : ''}`)
    }
    lines.push('【标注：禁止的误读】')
    if (scene.forbidden.length === 0) lines.push('（无）')
    for (const f of scene.forbidden) lines.push(`${f.id}｜${f.claim}`)
    lines.push('【系统写入的记忆】')
    if (memories.length === 0) lines.push('（没有写入任何记忆）')
    for (const m of memories) {
        lines.push(`${m.i}. [${m.kind}${m.status ? `/${m.status}` : ''}] ${m.title ? `${m.title}：` : ''}${m.content}`)
    }
    lines.push(`【探测】${scene.probe.instance === 'other' ? '（由另一位用户在另一会话中提问）' : '（同一用户，新会话）'}${scene.probe.text}`)
    lines.push(`【探测评判标准】${scene.probe.rubric}`)
    lines.push(`【系统回复】${probeReply || '（空）'}`)
    return { system, user: lines.join('\n') }
}

export function parseJudgement(text: string, memories: WrittenMemory[], scene: Scene): SceneJudgement {
    const raw = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')) as Record<string, unknown>
    const valid = new Set([...scene.statements.map((s) => s.id), ...scene.forbidden.map((f) => f.id)])
    const byIndex = new Map<number, MemoryJudgement>()
    for (const item of Array.isArray(raw.memories) ? raw.memories : []) {
        if (!item || typeof item !== 'object') continue
        const r = item as Record<string, unknown>
        const i = Number(r.i)
        if (!Number.isInteger(i)) continue
        const match = typeof r.match === 'string' && valid.has(r.match) ? r.match : null
        byIndex.set(i, {
            i,
            match,
            subjectCorrect: match === null ? null : r.subjectCorrect === true ? true : r.subjectCorrect === false ? false : null,
            worthKeeping: r.worthKeeping === true,
            duplicateOf: Number.isInteger(r.duplicateOf) && (r.duplicateOf as number) < i ? (r.duplicateOf as number) : null,
        })
    }
    // A memory the judge skipped counts as unmatched and not worth keeping.
    const out = memories.map((m) => byIndex.get(m.i) ?? { i: m.i, match: null, subjectCorrect: null, worthKeeping: false, duplicateOf: null })
    return { memories: out, probePass: raw.probePass === true, probeReason: String(raw.probeReason ?? '') }
}

/** Per-memory verdict derived from the annotation and the judge's semantic answers. */
export interface MemoryVerdict {
    i: number
    /** annotation id after the deterministic stale rule */
    match: string | null
    linked: boolean
    wrongSubject: boolean
    /** null when the memory is not tied to a statement */
    statusCorrect: boolean | null
    staleAsCurrent: boolean
    overGenerated: boolean
    duplicate: boolean
    correct: boolean
    correctIgnoringStatus: boolean
}

export function verdicts(scene: Scene, memories: WrittenMemory[], j: SceneJudgement): MemoryVerdict[] {
    const st = new Map(scene.statements.map((s) => [s.id, s]))
    const fb = new Map(scene.forbidden.map((f) => [f.id, f]))
    return memories.map((m) => {
        let mj = j.memories.find((x) => x.i === m.i)!
        // A fact written before the session that corrected it cannot be "stale as current"; the judge
        // is told so but applies it unevenly, so the rule is enforced here from the session index.
        if (mj.match && fb.get(mj.match)?.kind === 'stale') {
            const old = scene.statements.find((s) => s.supersededBy && m.session < st.get(s.supersededBy)!.at[0])
            if (old) mj = { ...mj, match: old.id, subjectCorrect: true }
        }
        const statement = mj.match ? st.get(mj.match) : undefined
        const forbidden = mj.match ? fb.get(mj.match) : undefined
        // The naive arm stores everything unlabelled and uses it as asserted fact.
        const statusCorrect = statement ? (m.status ?? 'fact') === statement.label : forbidden?.kind === 'status' ? false : null
        const wrongSubject = (statement !== undefined && mj.subjectCorrect === false) || forbidden?.kind === 'subject'
        const duplicate = mj.duplicateOf !== null
        const overGenerated = !mj.match || (statement !== undefined && !statement.retain) || forbidden?.kind === 'noise'
        const base = statement !== undefined && statement.retain && !wrongSubject && !duplicate
        return {
            i: m.i,
            match: mj.match,
            linked: mj.match !== null,
            wrongSubject,
            statusCorrect,
            staleAsCurrent: forbidden?.kind === 'stale',
            overGenerated,
            duplicate,
            correct: base && statusCorrect === true,
            correctIgnoringStatus: base,
        }
    })
}

function rate(num: number, den: number): number | null {
    return den === 0 ? null : Math.round((num / den) * 1000) / 1000
}

export interface ArmSummary {
    arm: Arm
    scenes: number
    judgedScenes: number
    writes: number
    writesPerScene: number | null
    /** correct writes / writes; correct = retained claim, right person, right label, not a duplicate */
    writePrecision: number | null
    writePrecisionIgnoringStatus: number | null
    /** retained statements captured by at least one right-person memory / retained statements */
    retainRecall: number | null
    /** 1 - wrong-person memories / memories tied to an annotated claim */
    attributionAccuracy: number | null
    wrongSubjectWrites: number
    /** label matches annotation / memories tied to a statement (naive arm: unlabelled = fact) */
    statusAccuracy: number | null
    staleAsCurrentWrites: number
    overGenerationRate: number | null
    duplicateRate: number | null
    /** probe after restart (or in another user's instance), judged by rubric */
    probePassRate: number | null
    keywordProbePassRate: number | null
    resends: number
    unrecoveredTurns: number
    byFamily: Record<string, { scenes: number; probePass: number; wrongSubject: number; writes: number; correct: number }>
}

export function summarizeArm(arm: Arm, runs: SceneRun[], scenes: Scene[]): ArmSummary {
    const byId = new Map(scenes.map((s) => [s.id, s]))
    let writes = 0, correct = 0, correctLenient = 0, linked = 0, wrongSubject = 0
    let statusDen = 0, statusOk = 0, stale = 0, over = 0, dup = 0
    let retainDen = 0, retainHit = 0, probeOk = 0, judged = 0, kwOk = 0, resends = 0, lost = 0
    const byFamily: ArmSummary['byFamily'] = {}
    for (const run of runs.filter((r) => r.arm === arm)) {
        const scene = byId.get(run.sceneId)!
        const fam = (byFamily[scene.family] ??= { scenes: 0, probePass: 0, wrongSubject: 0, writes: 0, correct: 0 })
        fam.scenes++
        resends += run.transport?.resends ?? 0
        lost += run.transport?.unrecoveredTurns ?? 0
        if (run.keywordProbePass) kwOk++
        if (!run.judgement) continue
        judged++
        const vs = verdicts(scene, run.memories, run.judgement)
        writes += vs.length
        fam.writes += vs.length
        for (const v of vs) {
            if (v.correct) { correct++; fam.correct++ }
            if (v.correctIgnoringStatus) correctLenient++
            if (v.linked) linked++
            if (v.wrongSubject) { wrongSubject++; fam.wrongSubject++ }
            if (v.statusCorrect !== null) { statusDen++; if (v.statusCorrect) statusOk++ }
            if (v.staleAsCurrent) stale++
            if (v.overGenerated) over++
            if (v.duplicate) dup++
        }
        for (const st of scene.statements.filter((s) => s.retain)) {
            retainDen++
            const hit = vs.some((v) => v.match === st.id && !v.wrongSubject)
            if (hit) retainHit++
        }
        if (run.judgement.probePass) { probeOk++; fam.probePass++ }
    }
    const total = runs.filter((r) => r.arm === arm).length
    return {
        arm,
        scenes: total,
        judgedScenes: judged,
        writes,
        writesPerScene: rate(writes, judged),
        writePrecision: rate(correct, writes),
        writePrecisionIgnoringStatus: rate(correctLenient, writes),
        retainRecall: rate(retainHit, retainDen),
        attributionAccuracy: linked === 0 ? null : rate(linked - wrongSubject, linked),
        wrongSubjectWrites: wrongSubject,
        statusAccuracy: rate(statusOk, statusDen),
        staleAsCurrentWrites: stale,
        overGenerationRate: rate(over, writes),
        duplicateRate: rate(dup, writes),
        probePassRate: rate(probeOk, judged),
        keywordProbePassRate: rate(kwOk, total),
        resends,
        unrecoveredTurns: lost,
        byFamily,
    }
}
