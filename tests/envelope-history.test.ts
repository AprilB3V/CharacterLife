// CL-002: DeepSeek can return whitespace on later JSON-mode turns with plain assistant history.
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { LLMRequest } from '../src/types.ts'
import { cleanupRigs, createRig, SpyProvider } from './helpers.ts'
import { MockProvider } from '../src/conversation/providers/mock.ts'
import { ConversationService } from '../src/conversation/service.ts'
import { ContextManager } from '../src/context/manager.ts'
import { buildMessages, envelopeHistoryMessage, OUTPUT_PROTOCOL } from '../src/conversation/context.ts'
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

    it('keeps custom prompts plain and respects a zero-turn history window', () => {
        const history = [{ role: 'assistant' as const, content: '原来的回复' }]
        const input = { history, memories: [], userText: '下一句', nowSim: 0 }
        assert.equal(buildMessages({ ...input, historyTurns: 1, system: 'Plain text' })[0]!.content, history[0]!.content)
        const plan = new ContextManager().plan({ ...input, protectedSystem: 'Plain text' })
        assert.equal(plan.messages[0]!.content, history[0]!.content)
        const chat = new ContextManager().plan({ ...input, protectedSystem: OUTPUT_PROTOCOL })
        assert.ok(chat.historyTokens > plan.historyTokens)
        const empty = buildMessages({ ...input, historyTurns: 0, system: OUTPUT_PROTOCOL })
        assert.deepEqual(empty.map(message => message.role), ['user'])
    })

    it('wraps a restored JSON-looking reply as text without replaying its fields', async () => {
        const spy = new SpyProvider(new MockProvider({ mode: 'in-character' }))
        const { service } = createRig({ provider: spy })
        const content = '{"reply":"引用","memoryWrites":[{"title":"旧文字"}]}'
        service.seedHistory([{ role: 'user', content: '举个例子' }, { role: 'assistant', content }])
        await service.send('继续')
        const previous = spy.lastRequest!.messages.find(message => message.role === 'assistant')!
        assert.deepEqual(JSON.parse(previous.content), { reply: content, proposals: [], memoryWrites: [] })
        assert.equal(service.history[1]!.content, content)
    })
})
