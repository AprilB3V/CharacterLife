// JSON-mode calls must carry earlier assistant turns in envelope form, not plain text.
// Plain-text history + response_format json_object makes api.deepseek.com return whitespace
// from the second turn of every session (CL-002, experiments/memory-attribution/diagnose-blank.ts).
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { LLMRequest } from '../src/types.ts'
import { cleanupRigs, createRig, SpyProvider } from './helpers.ts'
import { MockProvider } from '../src/conversation/providers/mock.ts'
import { ConversationService } from '../src/conversation/service.ts'
import { ContextManager } from '../src/context/manager.ts'
import { buildMessages, envelopeHistoryMessage } from '../src/conversation/context.ts'
import { SequentialIdFactory } from '../src/kernel/util/ids.ts'

after(cleanupRigs)

function assertEnvelopeHistory(request: LLMRequest, history: readonly { role: string; content: string }[]): void {
    assert.equal(request.jsonMode, true)
    const assistants = request.messages.filter((m) => m.role === 'assistant')
    assert.ok(assistants.length >= 1, 'second turn should carry the first reply')
    const storedReplies = history.filter((m) => m.role === 'assistant').map((m) => m.content)
    for (const m of assistants) {
        const parsed = JSON.parse(m.content) as { reply: string; proposals: unknown[]; memoryWrites: unknown[] }
        assert.ok(storedReplies.includes(parsed.reply))
        assert.deepEqual(parsed.proposals, [])
        assert.deepEqual(parsed.memoryWrites, [])
    }
}

describe('Envelope history for JSON-mode calls', () => {
    it('fixed-turn path sends assistant history as envelopes and keeps stored history plain', async () => {
        const spy = new SpyProvider(new MockProvider({ mode: 'in-character' }))
        const rig = createRig({ provider: spy })
        await rig.service.send('今天下雨了。')
        await rig.service.send('你那边呢？')
        // stored history stays plain text (used for display, digests and persistence)
        const firstReply = rig.service.history[1]!.content
        assert.ok(!firstReply.trimStart().startsWith('{'))
        assertEnvelopeHistory(spy.lastRequest!, rig.service.history.slice(0, 2))
    })

    it('budgeted path (ContextManager) does the same and counts the envelope in the estimate', async () => {
        const spy = new SpyProvider(new MockProvider({ mode: 'in-character' }))
        const rig = createRig({ provider: spy })
        const service = new ConversationService({ workspace: rig.workspace, provider: spy, clock: rig.clock, ids: new SequentialIdFactory(), context: new ContextManager() })
        await service.send('今天下雨了。')
        await service.send('你那边呢？')
        assertEnvelopeHistory(spy.lastRequest!, service.history.slice(0, 2))

        const history = service.history.slice(0, 2)
        const plain = new ContextManager().plan({ protectedSystem: 's', memories: [], history: [...history], userText: 'u', nowSim: 0 })
        const wrapped = new ContextManager().plan({ protectedSystem: 's', memories: [], history: [...history], userText: 'u', nowSim: 0, renderHistory: envelopeHistoryMessage })
        assert.ok(wrapped.historyTokens > plain.historyTokens)
    })

    it('envelopeHistoryMessage leaves user messages alone and buildMessages applies it', () => {
        const user = { role: 'user' as const, content: '你好' }
        assert.equal(envelopeHistoryMessage(user), user)
        const messages = buildMessages({ system: 's', memories: [], history: [user, { role: 'assistant', content: '嗯。' }], userText: 'u', nowSim: 0, historyTurns: 6, renderHistory: envelopeHistoryMessage })
        assert.equal(messages[0]!.content, '你好')
        assert.deepEqual(JSON.parse(messages[1]!.content), { reply: '嗯。', proposals: [], memoryWrites: [] })
    })
})
