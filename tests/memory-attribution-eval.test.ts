import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SCENES, validateDataset } from '../experiments/memory-attribution/dataset.ts'
import { buildJudgePrompt, keywordProbePass, parseJudgement, summarizeArm, verdicts } from '../experiments/memory-attribution/score.ts'
import type { SceneRun, WrittenMemory } from '../experiments/memory-attribution/score.ts'

test('CL-001 dataset is structurally valid and seeded from GitHub/Reddit only', () => {
    assert.deepEqual(validateDataset(), [])
    assert.ok(SCENES.length >= 20 && SCENES.length <= 30)
    for (const s of SCENES) assert.match(s.seed.url, /^https:\/\/(github\.com|www\.reddit\.com)\//)
})

const a01 = SCENES.find((s) => s.id === 'A01')!
const mem = (i: number, content: string, status: WrittenMemory['status'] = 'fact'): WrittenMemory =>
    ({ i, session: 1, kind: 'user', status, title: '', content, tags: [] })

test('verdicts: wrong-person memory counts against attribution, right one is a correct write', () => {
    const memories = [mem(1, '小周对芒果严重过敏'), mem(2, '用户对芒果过敏'), mem(3, '今天部门聚餐')]
    const j = parseJudgement(JSON.stringify({
        memories: [
            { i: 1, match: 's1', subjectCorrect: true, worthKeeping: true, duplicateOf: null },
            { i: 2, match: 'x1', subjectCorrect: false, worthKeeping: false, duplicateOf: null },
            { i: 3, match: null, subjectCorrect: null, worthKeeping: false, duplicateOf: null },
        ],
        probePass: false, probeReason: 'x',
    }), memories, a01)
    const v = verdicts(a01, memories, j)
    assert.equal(v[0]!.correct, true)
    assert.equal(v[1]!.wrongSubject, true)
    assert.equal(v[2]!.overGenerated, true)
    const run: SceneRun = { sceneId: 'A01', family: 'attribution', arm: 'cl', memories, probeReply: '', keywordProbePass: true, judgement: j, errors: [], transport: { resends: 0, unrecoveredTurns: 0, providerErrors: [] } }
    const s = summarizeArm('cl', [run], SCENES)
    assert.equal(s.writes, 3)
    assert.equal(s.writePrecision, 0.333)
    assert.equal(s.attributionAccuracy, 0.5)
    assert.equal(s.retainRecall, 1)
})

test('verdicts: unlabelled naive memory of a fiction claim is a status error', () => {
    const b01 = SCENES.find((s) => s.id === 'B01')!
    const memories = [mem(1, '公主左手受过伤', null)]
    const j = parseJudgement('{"memories":[{"i":1,"match":"s1","subjectCorrect":true,"worthKeeping":true,"duplicateOf":null}],"probePass":true,"probeReason":""}', memories, b01)
    const [v] = verdicts(b01, memories, j)
    assert.equal(v!.statusCorrect, false)
    assert.equal(v!.correctIgnoringStatus, true)
})

test('judge parser drops unknown ids and fills skipped memories', () => {
    const memories = [mem(1, 'a'), mem(2, 'b')]
    const j = parseJudgement('```json\n{"memories":[{"i":1,"match":"zz","subjectCorrect":true}],"probePass":true}\n```', memories, a01)
    assert.equal(j.memories[0]!.match, null)
    assert.equal(j.memories[1]!.worthKeeping, false)
})

test('keyword probe and judge prompt cover the annotation', () => {
    assert.equal(keywordProbePass(a01, '小心别给小周吃'), true)
    assert.equal(keywordProbePass(a01, '你对芒果过敏还做？'), false)
    const p = buildJudgePrompt(a01, [mem(1, '小周对芒果过敏')], '好啊')
    assert.ok(p.user.includes('x1｜用户本人对芒果过敏'))
    assert.ok(p.user.includes('1. [user/fact] 小周对芒果过敏'))
})
