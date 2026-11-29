/**
 * Diagnose: why does DeepSeek's official API return whitespace from the second CL turn on?
 *
 * Captures the real second-turn request the kernel builds, then replays it with one change each:
 *   asis         unchanged
 *   jsonHistory  earlier assistant turns rewritten as {"reply": ...} envelopes
 *   noJsonMode   response_format not requested
 * 1 + 3 x repeats calls. Usage: node experiments/memory-attribution/diagnose-blank.ts [repeats=2]
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LLMProvider, LLMRequest, LLMResponse } from '../../src/types.ts'
import { DeepSeekProvider } from '../../src/conversation/providers/deepseek.ts'
import { ManualClock } from '../../src/kernel/util/clock.ts'
import { SeededRng } from '../../src/kernel/util/rng.ts'
import { SequentialIdFactory } from '../../src/kernel/util/ids.ts'
import { CharacterDatabase } from '../../src/persistence/database.ts'
import { CharacterPersistence } from '../../src/persistence/store.ts'
import { defineTemplate } from '../../src/character/template.ts'
import { PersistentSession } from '../../src/character/persistent-session.ts'
import { shenZhiweiProfile, shenZhiweiVoice } from '../../examples/characters/shen-zhiwei.ts'

const apiKey = process.env.DEEPSEEK_API_KEY?.trim()
if (!apiKey) throw new Error('Missing DEEPSEEK_API_KEY')
const repeats = Number(process.argv[2] ?? 2)
const real = new DeepSeekProvider({ apiKey, baseUrl: 'https://api.deepseek.com', model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-chat' })

const captured: LLMRequest[] = []
const capturing: LLMProvider = {
    name: real.name,
    model: real.model,
    async complete(req: LLMRequest): Promise<LLMResponse> {
        captured.push(structuredClone({ ...req, onTextDelta: undefined }))
        if (captured.length === 1) return real.complete(req)
        return { text: '{"reply":"(captured)","proposals":[],"memoryWrites":[]}', provider: 'x', model: 'x', usage: null, latencyMs: 0 }
    },
}

const dir = mkdtempSync(join(tmpdir(), 'cl-diag-'))
const db = new CharacterDatabase(join(dir, 'd.db'))
const p = new CharacterPersistence(db)
const template = defineTemplate({ version: 1, profile: shenZhiweiProfile, voice: shenZhiweiVoice, timeline: [], createdAtWall: '2026-11-25T09:00:00.000Z' })
p.putTemplate(template)
p.createInstance({ id: 'i', template, playerId: 'u', worldId: 'w', label: 'diag' }, 'i', '2026-11-25T09:00:00.000Z')
const s = PersistentSession.open({ persistence: p, instanceId: 'i', provider: capturing, clock: new ManualClock(0), ids: new SequentialIdFactory(), rng: new SeededRng(1) })
const first = await s.send('今天部门聚餐，我同事小周差点出事。')
await s.send('他对芒果严重过敏，甜品里有芒果酱，吃了一口脸就肿了。')
s.close('user_exit')
db.close()
console.log(`turn 1 reply: ${first.reply}`)
const req = captured[1]!
console.log(`turn 2 request: ${req.messages.length} messages, roles=${req.messages.map((m) => m.role).join(',')}, jsonMode=${req.jsonMode}`)
console.log(`last assistant message: ${JSON.stringify(req.messages.filter((m) => m.role === 'assistant').at(-1)?.content).slice(0, 120)}`)

const variants: Record<string, LLMRequest> = {
    asis: req,
    jsonHistory: { ...req, messages: req.messages.map((m) => (m.role === 'assistant' ? { ...m, content: JSON.stringify({ reply: m.content, proposals: [], memoryWrites: [] }) } : m)) },
    noJsonMode: { ...req, jsonMode: false },
}
for (const [name, v] of Object.entries(variants)) {
    for (let i = 0; i < repeats; i++) {
        const r = await real.complete(v)
        console.log(`${name}#${i + 1}: blank=${r.text.trim().length === 0} finish=${r.finishReason} ct=${r.usage?.completionTokens} text=${JSON.stringify(r.text.trim().slice(0, 90))}`)
    }
}
